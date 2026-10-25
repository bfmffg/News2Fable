import type { ExtractedFacts, FactDraft } from "@/lib/types";

/**
 * 难点 1「事实抽取的准确性与稳定性」的第二道防线 —— 逐字片段（verbatim span）对齐。
 *
 * 这里是「span 先行」的执行端：模型先锁定原文片段（S12），再从片段里复制 evidence，
 * 服务端只认「能不能在原文里对齐出连续区间」，不认模型的自我声明。
 *
 * 早期版本用 bigram 覆盖率判断 evidence，问题是：
 *   - 只要用词相近就算过，「把两句话合成一句」也能拿到 0.85；
 *   - 只给出一个比例，说不清「错在哪」，重抽时模型仍然不知道该怎么改。
 *
 * 现在的判定链：
 *   1. 把正文归一化（NFKC + 去标点/空白），同时保留「归一化下标 → 原文下标」的映射；
 *   2. evidence 先在归一化正文里找逐字命中（exact）；
 *   3. 找不到就用 4-gram 锚点定位候选起点，在候选窗口上做有界编辑距离对齐（aligned）：
 *      允许少量标点/空格/错别字，阈值由 AlignmentTolerance 控制（高保真更严）；
 *   4. 放宽档位下再补一条「语序微调」通道（reordered）：窗口内 bigram 乱序重合率够高也算同一表述；
 *   5. 仍然不过就判 unverified，并把「原文最接近的片段」一起带出去 ——
 *      这既让界面能解释，也让重抽提示词能直接告诉模型「原文其实这么写」。
 *
 * 归一化坐标 → 原文坐标的映射还让「数字是否出现在证据附近」可以精确判断，
 * 而不是像以前那样「数字只要在全文出现过就算」。
 */

/** 占位符：模型没找到原文时的偷懒写法（注意别把「战略」这类正常词判进来）。 */
const PLACEHOLDER = /(……|\.\.\.|原文未|未提及|无明确|不详|此处省略|（略）|\(略\))/;

/** 归一化后短于该长度的引文只接受逐字命中（「中国」这类词太容易假阳性）。 */
const MIN_QUOTE = 4;
/** 短于该长度的引文不做模糊对齐，避免误判。 */
const STRICT_QUOTE = 8;
/** 数字必须出现在证据区间前后多少字以内，才算「在对应位置附近」。 */
const NUMBER_NEAR_RADIUS = 20;

/* ------------------------------------------------------------------ *
 * 归一化 + 下标映射
 * ------------------------------------------------------------------ */

export function normalizeForMatch(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[\p{P}\p{S}]+/gu, "");
}

/**
 * 正文索引：归一化文本 + 「归一化下标 → 原文下标」映射。
 * 逐字符归一化（而不是整串归一化）才能保证映射不串位。
 */
export type ArticleIndex = {
  norm: string;
  map: number[];
  raw: string;
};

export function buildArticleIndex(text: string): ArticleIndex {
  const chars: string[] = [];
  const map: number[] = [];
  let offset = 0;
  for (const ch of text) {
    const normalized = ch.normalize("NFKC").toLowerCase();
    for (const piece of normalized) {
      if (/[\s\u3000\p{P}\p{S}]/u.test(piece)) continue;
      chars.push(piece);
      map.push(offset);
    }
    offset += ch.length;
  }
  return { norm: chars.join(""), map, raw: text };
}

/** 归一化区间 → 原文片段（带少量上下文，方便人读）。 */
function snippetOf(index: ArticleIndex, start: number, end: number, pad = 8): string {
  if (index.map.length === 0) return "";
  const from = index.map[Math.max(0, Math.min(start, index.map.length - 1))];
  const last = index.map[Math.max(0, Math.min(Math.max(start, end - 1), index.map.length - 1))];
  const a = Math.max(0, from - pad);
  const b = Math.min(index.raw.length, last + 1 + pad);
  const text = index.raw.slice(a, b).replace(/\s+/g, " ").trim();
  return `${a > 0 ? "…" : ""}${text}${b < index.raw.length ? "…" : ""}`;
}

/* ------------------------------------------------------------------ *
 * 候选 span（「span 先行」的输入侧）
 * ------------------------------------------------------------------ */

/**
 * 原文被切成可编号的候选片段。抽取阶段把编号片段喂给模型，
 * 模型只需要「选一个片段 + 从里面复制」，而不是一边读一边自己组织语言。
 */
export type ArticleSpan = {
  /** S1、S2… */
  id: string;
  /** 片段原文（含标点，保证复制出来就是逐字） */
  text: string;
  /** 原文下标 */
  start: number;
  end: number;
};

const SPAN_MAX_CHARS = 140;
const SPAN_MIN_CHARS = 8;

/**
 * 把正文切成句子级候选片段：先按句末标点切，太短的并进上一条，
 * 太长的再按逗号切开。这样每个片段都短到可以整段复制，又保留完整语义。
 */
export function buildArticleSpans(content: string, maxSpans = 160): ArticleSpan[] {
  const sentences: { text: string; start: number }[] = [];
  const pattern = /[^。！？!?；;\n]+[。！？!?；;]?/g;
  let matched: RegExpExecArray | null;
  while ((matched = pattern.exec(content)) !== null) {
    const raw = matched[0];
    const text = raw.trim();
    if (!text) continue;
    const leading = raw.length - raw.trimStart().length;
    sentences.push({ text, start: matched.index + leading });
  }

  const merged: { text: string; start: number }[] = [];
  for (const item of sentences) {
    const last = merged[merged.length - 1];
    if (last && (last.text.length < SPAN_MIN_CHARS || item.text.length < SPAN_MIN_CHARS)) {
      const end = item.start + item.text.length;
      last.text = content.slice(last.start, end).trim();
      continue;
    }
    merged.push({ ...item });
  }

  const split: { text: string; start: number }[] = [];
  for (const item of merged) {
    if (item.text.length <= SPAN_MAX_CHARS) {
      split.push(item);
      continue;
    }
    let cursor = 0;
    while (cursor < item.text.length) {
      const window = item.text.slice(cursor, cursor + 80);
      let cut = cursor + window.length;
      if (cut < item.text.length) {
        const lastBreak = Math.max(
          window.lastIndexOf("，"),
          window.lastIndexOf("、"),
          window.lastIndexOf(","),
        );
        if (lastBreak >= 20) cut = cursor + lastBreak + 1;
      }
      const piece = item.text.slice(cursor, cut);
      const text = piece.trim();
      if (text) {
        split.push({ text, start: item.start + cursor + (piece.length - piece.trimStart().length) });
      }
      cursor = cut;
    }
  }

  return split.slice(0, maxSpans).map((item, position) => ({
    id: `S${position + 1}`,
    text: item.text,
    start: item.start,
    end: item.start + item.text.length,
  }));
}

/** 把候选片段渲染成提示词里的编号列表。 */
export function renderSpans(spans: ArticleSpan[]): string {
  return spans.map((span) => `[${span.id}] ${span.text}`).join("\n");
}

/** 归一化区间落在哪个候选片段里（用于核对模型标注的 span 是否属实）。 */
export function spanOfRange(
  index: ArticleIndex,
  spans: ArticleSpan[],
  range: [number, number] | undefined,
): ArticleSpan | null {
  if (!range) return null;
  const rawStart = index.map[range[0]];
  if (rawStart === undefined) return null;
  return spans.find((span) => rawStart >= span.start && rawStart < span.end) ?? null;
}

/* ------------------------------------------------------------------ *
 * 容忍度：同一套对齐算法，按保真度换阈值
 * ------------------------------------------------------------------ */

/**
 * 对齐容忍度。抽取阶段一律用 strict（证据必须是逐字）；
 * 生成阶段按 fidelity 放宽，用来判断「原文关键短语有没有被保留」。
 */
export type AlignmentTolerance = {
  label: "strict" | "balanced" | "loose";
  /** 有界编辑距离通道的相似度下限 */
  minSimilarity: number;
  /** 允许的编辑比例（相对引文长度） */
  maxEditRatio: number;
  /** 允许的绝对编辑数上限，防止长引文容忍过度改写 */
  maxEdits: number;
  /** 是否允许「语序微调」通道 */
  allowReorder: boolean;
  /** 语序微调通道要求的窗口内 bigram 乱序重合率 */
  minReorderRecall: number;
};

/** 抽取阶段默认：允许错别字/标点差异，不接受改写，也不接受语序调整。 */
export const STRICT_TOLERANCE: AlignmentTolerance = {
  label: "strict",
  minSimilarity: 0.93,
  maxEditRatio: 0.06,
  maxEdits: 3,
  allowReorder: false,
  minReorderRecall: 1,
};

/**
 * 按保真度给容忍度：高保真只接受逐字（连语序都不放宽），
 * 低保真允许语序调整与少量改写，用于判断「关键表述有没有以某种形式出现」。
 *
 * 注意：抽取阶段永远用 STRICT —— 证据必须是逐字的，和保真度无关。
 * 这里的梯度只作用于「生成后判断原文表述被保留了多少」。
 */
export function toleranceForFidelity(fidelity: number): AlignmentTolerance {
  if (fidelity >= 90) {
    return {
      label: "strict",
      minSimilarity: 0.95,
      maxEditRatio: 0.04,
      maxEdits: 2,
      allowReorder: false,
      minReorderRecall: 1,
    };
  }
  if (fidelity >= 80) {
    return {
      label: "strict",
      minSimilarity: 0.93,
      maxEditRatio: 0.06,
      maxEdits: 3,
      // 允许语序微调，但要求内容几乎完全一致（bigram 乱序重合率 0.9）
      allowReorder: true,
      minReorderRecall: 0.9,
    };
  }
  if (fidelity >= 50) {
    return {
      label: "balanced",
      minSimilarity: 0.9,
      maxEditRatio: 0.08,
      maxEdits: 6,
      allowReorder: true,
      minReorderRecall: 0.85,
    };
  }
  return {
    label: "loose",
    minSimilarity: 0.85,
    maxEditRatio: 0.12,
    maxEdits: 8,
    allowReorder: true,
    minReorderRecall: 0.78,
  };
}

/* ------------------------------------------------------------------ *
 * 覆盖率（保留给一致性检查做「痕迹」判断，不再用于证据定位）
 * ------------------------------------------------------------------ */

function bigrams(text: string): string[] {
  if (text.length <= 1) return text ? [text] : [];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i += 1) out.push(text.slice(i, i + 2));
  return out;
}

/** needle 的 bigram 有多少比例出现在 haystack 里（方向性覆盖，不是对称相似度）。 */
export function coverageRatio(haystackNorm: string, needleNorm: string): number {
  const grams = bigrams(needleNorm);
  if (!grams.length) return 0;
  const pool = new Map<string, number>();
  for (const gram of bigrams(haystackNorm)) {
    pool.set(gram, (pool.get(gram) ?? 0) + 1);
  }
  let hit = 0;
  for (const gram of grams) {
    const left = pool.get(gram) ?? 0;
    if (left > 0) {
      hit += 1;
      pool.set(gram, left - 1);
    }
  }
  return hit / grams.length;
}

/* ------------------------------------------------------------------ *
 * 编辑距离 + 窗口对齐
 * ------------------------------------------------------------------ */

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array<number>(b.length + 1);
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

type Alignment = { start: number; length: number; distance: number; similarity: number };

/**
 * 用 4-gram 锚点找候选起点，再在候选窗口上做有界编辑距离对齐。
 * 只看窗口而不是全文，是为了避免「局部相似但整体改写」被误判为命中。
 */
function alignEvidence(norm: string, needle: string): Alignment | null {
  const k = Math.min(4, needle.length);
  const spread = needle.length - k;
  const offsets =
    spread <= 0 ? [0] : [...new Set([0, Math.floor(spread / 3), Math.floor((2 * spread) / 3), spread])];

  const starts = new Set<number>();
  for (const offset of offsets) {
    const gram = needle.slice(offset, offset + k);
    if (!gram) continue;
    let from = 0;
    let hits = 0;
    while (hits < 4) {
      const at = norm.indexOf(gram, from);
      if (at < 0) break;
      const start = at - offset;
      if (start >= 0 && start < norm.length) starts.add(start);
      from = at + 1;
      hits += 1;
    }
  }
  if (starts.size === 0) return null;

  let best: Alignment | null = null;
  for (const start of starts) {
    for (const delta of [0, -1, 1, -2, 2]) {
      const length = needle.length + delta;
      if (length <= 0 || start + length > norm.length) continue;
      const distance = editDistance(needle, norm.slice(start, start + length));
      const similarity = 1 - distance / Math.max(needle.length, length);
      if (
        !best ||
        distance < best.distance ||
        (distance === best.distance && similarity > best.similarity)
      ) {
        best = { start, length, distance, similarity };
      }
    }
  }
  return best;
}

/**
 * 对齐失败时的兜底提示：用由长到短的 n-gram 找一处最像的原文位置。
 * 目的不是判它通过，而是让重抽提示能说「原文其实这么写」，比单纯说「找不到」有用得多。
 */
function closestHint(norm: string, needle: string): { start: number; length: number } | null {
  for (let k = Math.min(6, needle.length); k >= 2; k -= 1) {
    const spread = needle.length - k;
    const offsets = spread <= 0 ? [0] : [...new Set([0, Math.floor(spread / 2), spread])];
    for (const offset of offsets) {
      const gram = needle.slice(offset, offset + k);
      if (!gram) continue;
      const at = norm.indexOf(gram);
      if (at < 0) continue;
      const start = Math.max(0, at - offset);
      return { start, length: Math.min(needle.length, norm.length - start) };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 证据定位
 * ------------------------------------------------------------------ */

export type EvidenceMatch = {
  verified: boolean;
  /** exact=逐字命中；aligned=有界编辑距离对齐；reordered=语序微调；none=定位不到 */
  method: "exact" | "aligned" | "reordered" | "none";
  similarity: number;
  /** 归一化坐标 [start, end) */
  span?: [number, number];
  /** 原文中对应（或最接近）的片段，用于界面解释与重抽提示 */
  closest?: string;
  /** 对齐所需编辑次数，0 表示逐字 */
  edits: number;
  /** 引文过短，即使命中也不足以单独支撑一条事实 */
  weak: boolean;
};

type AlignmentVerdict = {
  verified: boolean;
  method: "aligned" | "reordered" | "none";
  similarity: number;
  edits: number;
  alignment: Alignment | null;
};

/**
 * 两条通道合一的判定：
 *   ① 有界编辑距离（语序不变，允许错别字/标点差异）；
 *   ② 语序微调（同一批词换了顺序，编辑距离难看但 bigram 重合率高）。
 * 抽取阶段用 STRICT（只开①），生成阶段按 fidelity 决定是否开②。
 */
function evaluateAlignment(
  norm: string,
  needle: string,
  tolerance: AlignmentTolerance,
): AlignmentVerdict {
  const alignment = alignEvidence(norm, needle);
  if (!alignment) {
    return { verified: false, method: "none", similarity: 0, edits: 0, alignment: null };
  }

  const allowedEdits = Math.min(
    tolerance.maxEdits,
    Math.max(1, Math.floor(needle.length * tolerance.maxEditRatio)),
  );
  if (alignment.distance <= allowedEdits && alignment.similarity >= tolerance.minSimilarity) {
    return {
      verified: true,
      method: "aligned",
      similarity: alignment.similarity,
      edits: alignment.distance,
      alignment,
    };
  }

  if (tolerance.allowReorder) {
    // 语序微调：同一批词换了顺序时，编辑距离会很难看（跨块的 bigram 全断了），
    // 所以在锚点附近开一个更宽的窗口，用「bigram 乱序重合率」再判一次。
    const base = alignment.start;
    const step = Math.max(1, Math.floor(needle.length * 0.3));
    const starts = [
      base,
      Math.max(0, base - step),
      Math.max(0, base - step * 2),
      Math.max(0, base - needle.length),
    ];
    const lengths = [
      needle.length,
      Math.ceil(needle.length * 1.3),
      Math.ceil(needle.length * 1.7),
      Math.ceil(needle.length * 2.1),
    ];
    let recall = 0;
    for (const start of new Set(starts)) {
      for (const length of lengths) {
        const end = Math.min(norm.length, start + length);
        if (end - start < MIN_QUOTE) continue;
        recall = Math.max(recall, coverageRatio(norm.slice(start, end), needle));
      }
    }
    if (recall >= tolerance.minReorderRecall) {
      return {
        verified: true,
        method: "reordered",
        similarity: recall,
        edits: alignment.distance,
        alignment,
      };
    }
  }

  return {
    verified: false,
    method: "none",
    similarity: Math.max(0, Math.min(1, alignment.similarity)),
    edits: alignment.distance,
    alignment,
  };
}

export function locateEvidence(
  index: ArticleIndex,
  evidence: string,
  tolerance: AlignmentTolerance = STRICT_TOLERANCE,
): EvidenceMatch {
  const raw = evidence.trim();
  const base: EvidenceMatch = {
    verified: false,
    method: "none",
    similarity: 0,
    edits: 0,
    weak: false,
  };
  if (!raw || PLACEHOLDER.test(raw)) return base;

  const needle = normalizeForMatch(raw);
  if (!needle) return base;

  const weak = needle.length < MIN_QUOTE;
  const exactAt = index.norm.indexOf(needle);
  if (exactAt >= 0) {
    return {
      verified: true,
      method: "exact",
      similarity: 1,
      edits: 0,
      weak,
      span: [exactAt, exactAt + needle.length],
      closest: snippetOf(index, exactAt, exactAt + needle.length),
    };
  }

  // 短引文不做模糊对齐：四个字以内的改写和原文几乎无法区分
  if (needle.length < STRICT_QUOTE) return { ...base, weak };

  const verdict = evaluateAlignment(index.norm, needle, tolerance);
  const alignment = verdict.alignment;
  if (!alignment) {
    const hint = closestHint(index.norm, needle);
    return {
      ...base,
      weak,
      closest: hint ? snippetOf(index, hint.start, hint.start + hint.length) : undefined,
    };
  }

  return {
    verified: verdict.verified,
    method: verdict.verified ? verdict.method : "none",
    similarity: verdict.similarity,
    edits: verdict.edits,
    weak,
    span: [alignment.start, alignment.start + alignment.length],
    closest: snippetOf(index, alignment.start, alignment.start + alignment.length),
  };
}

/**
 * 判断一段文字（例如故事正文）里是否用上了某个原文短语。
 * 与 locateEvidence 共用同一套容忍度，避免「抽取严、生成松」两套标准。
 */
export function phraseUsage(
  text: string,
  phrase: string,
  tolerance: AlignmentTolerance,
): { used: boolean; similarity: number; method: "exact" | "aligned" | "reordered" | "none" } {
  const norm = normalizeForMatch(text);
  const needle = normalizeForMatch(phrase);
  if (!needle) return { used: false, similarity: 0, method: "none" };
  if (norm.includes(needle)) return { used: true, similarity: 1, method: "exact" };
  if (needle.length < STRICT_QUOTE) return { used: false, similarity: 0, method: "none" };
  const verdict = evaluateAlignment(norm, needle, tolerance);
  return {
    used: verdict.verified,
    similarity: verdict.similarity,
    method: verdict.verified ? verdict.method : "none",
  };
}

/** 把定位失败翻译成一句模型/用户都能看懂的话。 */
export function explainMiss(match: EvidenceMatch, evidence: string): string {
  const quote = evidence.trim().slice(0, 50) || "（空）";
  if (!evidence.trim()) return "没有提供 evidence";
  if (match.weak) return `引文「${quote}」太短，且未在原文逐字命中`;
  const hint = match.closest ? `；原文最接近的片段是「${match.closest}」` : "";
  const percent = Math.round(match.similarity * 100);
  if (match.closest) {
    return `引文「${quote}」在原文中定位不到（最接近处仅 ${percent}% 相似${hint}）`;
  }
  return `引文「${quote}」在原文中定位不到${hint}`;
}

/* ------------------------------------------------------------------ *
 * 数字规范化
 * ------------------------------------------------------------------ */

/**
 * 优化点（数字规范化）：把「约 20」「20 多」「20% 以上」这类近似说法剥成核心数字，
 * 否则原文写「约 20」、故事写「20」会被判成丢数字 —— 这在新闻里极其常见。
 */
const APPROX_PREFIX = /^(大约|约|近|接近|超过|逾|不足|不到|多达|高达|将近|约莫|仅|只|超)+/;
const APPROX_SUFFIX = /(左右|上下|以上|以下|多|余|开外)$/;

/** 归一化后的「核心数字」：去掉约/近/多/余等修饰，保留数字本体。 */
export function numberCore(value: string): string {
  const norm = normalizeForMatch(value);
  const core = norm.replace(APPROX_PREFIX, "").replace(APPROX_SUFFIX, "");
  return core || norm;
}

/** 数字在原文/故事里可能出现的等价写法：阿拉伯数字、中文数字、百分之… */
export function numberForms(value: string, unit = ""): string[] {
  const forms = new Set<string>();
  const norm = normalizeForMatch(value);
  if (norm) forms.add(norm);

  // 去掉「约/近/多/余」后再生成等价写法：「约 20」与「20」视为同一数字
  const core = numberCore(value);
  if (core) forms.add(core);

  const unitNorm = normalizeForMatch(unit);
  const isPercent = /[%％]/.test(unit) || /[%％]/.test(value);
  // 小数（3.5 万）换算成中文会失真（3.5 万 ≠ 三十五万），所以只对整数生成中文写法
  const hasDecimal = /[.．]/.test(value);

  // 中文数字 → 阿拉伯数字（原文写「二十」，故事写「20」也要认）
  const arabic = chineseToArabic(core);
  if (arabic !== null) {
    forms.add(String(arabic));
    if (unitNorm) {
      forms.add(core + unitNorm);
      forms.add(String(arabic) + unitNorm);
    }
    if (isPercent) forms.add(`百分之${arabic}`);
    return [...forms].filter(Boolean);
  }

  if (hasDecimal || !/^\d{1,4}$/.test(core)) return [...forms].filter(Boolean);

  const numeric = Number(core);
  const chinese = chineseInteger(numeric);
  if (!chinese) return [...forms].filter(Boolean);

  // 「两」只用于「两个/两百/两千」这类写法，不能说「两十」
  const liang = /^二[百千万]?$/.test(chinese) ? `两${chinese.slice(1)}` : null;

  // 两位数以上（二十、三百）本身就有特征，可以单独作为等价写法；
  // 个位数（一、三）在中文里太常见，必须连着量词一起命中才算（三只、两个人）。
  if (numeric >= 10) {
    forms.add(chinese);
    if (liang) forms.add(liang);
  }
  if (unitNorm) {
    forms.add(chinese + unitNorm);
    if (liang) forms.add(liang + unitNorm);
  }
  if (isPercent) {
    forms.add(`百分之${chinese}`);
    forms.add(`百分之${core}`);
  }
  return [...forms].filter(Boolean);
}

const CN_DIGIT_VALUE: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const CN_UNIT_VALUE: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
  万: 10000,
  亿: 100000000,
};

/**
 * 中文数字 → 阿拉伯数字（「二十」→20、「三百」→300）。
 * 只处理整数写法；带小数或量词的（如「两小时」）返回 null，交给上层按原文比对。
 */
export function chineseToArabic(text: string): number | null {
  if (!text || !/^[零一二三四五六七八九十百千万亿两]+$/.test(text)) return null;
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const ch of text) {
    const value = CN_DIGIT_VALUE[ch];
    if (value !== undefined) {
      digit = value;
      continue;
    }
    const unit = CN_UNIT_VALUE[ch];
    if (unit === undefined) return null;
    if (unit >= 10000) {
      section = (section + digit) * unit;
      total += section;
      section = 0;
    } else {
      section += (digit || 1) * unit;
    }
    digit = 0;
  }
  return total + section + digit;
}

const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const CN_UNITS = ["", "十", "百", "千"];

/** 0-9999 的中文写法，用于「20 个」↔「二十把椅子」这类等价判断。 */
function chineseInteger(value: number): string | null {
  if (!Number.isInteger(value) || value < 0 || value > 9999) return null;
  if (value < 10) return CN_DIGITS[value];
  if (value === 10) return "十";
  if (value < 20) return `十${CN_DIGITS[value % 10]}`;
  const digits = String(value).split("").map(Number);
  let out = "";
  let pendingZero = false;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = digits[i];
    if (digit === 0) {
      pendingZero = out.length > 0;
      continue;
    }
    if (pendingZero) {
      out += "零";
      pendingZero = false;
    }
    out += CN_DIGITS[digit] + CN_UNITS[digits.length - 1 - i];
  }
  return out || null;
}

/** 数字是否真的出现在原文里（含中文写法）。 */
export function numberGrounded(index: ArticleIndex, value: string, unit = ""): boolean {
  return numberForms(value, unit).some((form) => form && index.norm.includes(form));
}

/**
 * 「span 先行」的数字约束：数字必须出现在证据对齐区间的前后 NUMBER_NEAR_RADIUS 字以内。
 *
 * 只看全文出现过是不够的 —— 那样模型可以把「300 万元」从别的段落搬过来。
 * 但也不能只要求「证据里必须含数字」：原文常写成「改造经费来自市财政拨款 300 万元」，
 * 而模型只引了前半句。用「区间邻域」兼顾两者。
 */
export function numberNearSpan(
  index: ArticleIndex,
  value: string,
  unit: string,
  span: [number, number] | undefined,
  radius = NUMBER_NEAR_RADIUS,
): boolean {
  const forms = numberForms(value, unit);
  if (forms.length === 0) return false;
  if (!span) return numberGrounded(index, value, unit);

  const from = Math.max(0, span[0] - radius);
  const to = Math.min(index.norm.length, span[1] + radius);
  const window = index.norm.slice(from, to);
  return forms.some((form) => form && window.includes(form));
}

/* ------------------------------------------------------------------ *
 * 实体名规范化（别名 / 简称 / 职务代称）
 * ------------------------------------------------------------------ */

/**
 * 优化点（实体别名容忍）：新闻里同一个实体常换着叫 —— 全名「市图书馆」、简称「图书馆」、
 * 职务代称「馆长」、指代「该馆 / 馆方」。只认全名会把正常故事判成「实体缺席」，
 * 进而触发没必要的重写。
 *
 * 规则（都很保守，避免「任何机构都算同一个」）：
 *   - 全名去首字、取后三字（市图书馆 → 图书馆），人物再取后两字（约瑟夫·拜登 → 拜登）；
 *   - 职务称谓只在它本来就出现在该实体的事实文本里时才生效；
 *   - 指代只在实体名含同一中心词时才生效（图书馆 → 该馆 / 馆方）。
 */
const TITLE_WORDS = [
  "市长",
  "副市长",
  "省长",
  "县长",
  "区长",
  "镇长",
  "局长",
  "馆长",
  "校长",
  "院长",
  "所长",
  "会长",
  "主任",
  "书记",
  "部长",
  "董事长",
  "总经理",
  "经理",
  "负责人",
  "发言人",
  "主席",
  "店主",
  "店长",
  "站长",
  "厂长",
  "村长",
  "队长",
];

const ANAPHORA_FORMS: [string, string][] = [
  ["该公司", "公司"],
  ["该企业", "企业"],
  ["该机构", "机构"],
  ["该单位", "单位"],
  ["该市", "市"],
  ["该县", "县"],
  ["该省", "省"],
  ["该区", "区"],
  ["该镇", "镇"],
  ["该馆", "馆"],
  ["该院", "院"],
  ["该校", "校"],
  ["该站", "站"],
  ["该厂", "厂"],
  ["馆方", "馆"],
  ["校方", "校"],
  ["院方", "院"],
  ["当局", "政府"],
  ["官方", "政府"],
  ["当地政府", "政府"],
  ["有关部门", "部门"],
];

/**
 * 生成一个实体在故事里可能出现的各种叫法（全部是归一化后的字符串）。
 * `text` 传该实体的事实文本（role + evidence），用来判断职务称谓是否成立。
 * `anaphora` 默认 true：只在「实体是否出场」这类判断里用；
 *   判断「它做了什么」时必须传 false —— 否则「馆方」会被同时算到「市图书馆」和「馆方」两个实体头上，
 *   把一个实体的行为矛盾错记到另一个实体身上。
 */
export function entityNameForms(input: {
  name: string;
  type?: string;
  text?: string;
  anaphora?: boolean;
}): string[] {
  const norm = normalizeForMatch(input.name);
  if (!norm) return [];
  const forms = new Set<string>([norm]);

  if (norm.length >= 4) {
    forms.add(norm.slice(-3));
    if (norm.length - 1 >= 3) forms.add(norm.slice(1));
  }
  if (input.type === "person" && norm.length >= 4) forms.add(norm.slice(-2));

  const factText = normalizeForMatch(input.text ?? "");
  if (factText) {
    for (const title of TITLE_WORDS) {
      if (factText.includes(title)) forms.add(title);
    }
  }

  if (input.anaphora !== false) {
    for (const [anaphor, head] of ANAPHORA_FORMS) {
      if (!head) continue;
      // 单字中心词要求落在实体名末尾（图书馆 → 该馆），否则「市财政局」会被算成「该市」
      const matched = head.length === 1 ? norm.endsWith(head) : norm.includes(head);
      if (matched) forms.add(anaphor);
    }
  }

  return [...forms].filter((form) => form.length >= 2);
}

/* ------------------------------------------------------------------ *
 * 草稿校验
 * ------------------------------------------------------------------ */

function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

export type VerifyResult = {
  facts: ExtractedFacts;
  /** 定位失败的证据，用于让模型重抽时知道自己错在哪 */
  unverifiedEvidence: string[];
  /** 被直接剔除的条目（幻觉数字等），用于抽取轮次之间的告警 */
  dropped: string[];
  /** 各分类的定位情况，便于界面/日志解释「哪一类事实不可靠」 */
  stats: {
    total: number;
    verified: number;
    coverage: number;
    byCategory: Record<string, { total: number; verified: number }>;
  };
};

const CATEGORY_LABELS: Record<string, string> = {
  entities: "实体",
  timeline: "时间线",
  numbers: "数字",
  causal_links: "因果",
  disputes: "争议",
};

export type VerifyOptions = {
  /** 候选 span 列表（span 先行模式）。不传则按需从正文切分。 */
  spans?: ArticleSpan[];
  /** 对齐容忍度；抽取阶段固定 STRICT，生成阶段按 fidelity 放宽。 */
  tolerance?: AlignmentTolerance;
};

export function verifyDraft(
  draft: FactDraft,
  articleContent: string,
  options: VerifyOptions = {},
): VerifyResult {
  const index = buildArticleIndex(articleContent);
  const tolerance = options.tolerance ?? STRICT_TOLERANCE;
  const unverified: string[] = [];
  const dropped: string[] = [];
  const warnings: string[] = [];
  const spanMismatches: string[] = [];
  const byCategory: Record<string, { total: number; verified: number }> = {};
  const stats = { total: 0, verified: 0 };

  // 只有模型确实标了 span 才建索引，避免无谓开销
  const declaresSpan = [
    ...draft.entities,
    ...draft.timeline,
    ...draft.numbers,
    ...draft.causal_links,
    ...draft.disputes,
  ].some((item) => (item.span ?? "").trim().length > 0);
  const spans = options.spans ?? (declaresSpan ? buildArticleSpans(articleContent) : []);
  const spanById = new Map(spans.map((span) => [span.id.toUpperCase(), span]));

  const begin = (category: string) => {
    stats.total += 1;
    byCategory[category] ??= { total: 0, verified: 0 };
    byCategory[category].total += 1;
    return byCategory[category];
  };
  const pass = (bucket: { total: number; verified: number }) => {
    stats.verified += 1;
    bucket.verified += 1;
  };

  /** 实体名本身是否在原文出现（防止「证据是抄的，名字是编的」）。 */
  const nameGrounded = (name: string): boolean => {
    const norm = normalizeForMatch(name);
    return norm.length > 0 && index.norm.includes(norm);
  };

  /**
   * 核对模型标注的 span：null=没标或编号无效（忽略），true=证据确实落在该片段，
   * false=标错了位置（证据在原文别处，仍然算通过，但要让用户知道标注不可信）。
   */
  const spanCheck = (spanId: string, match: EvidenceMatch): boolean | null => {
    const declared = spanById.get((spanId ?? "").trim().toUpperCase());
    if (!declared || !match.span) return null;
    const actual = spanOfRange(index, spans, match.span);
    return actual ? actual.id === declared.id : null;
  };

  /** 定位失败时补一句「你标的那段原文其实这么写」，这是重抽能不能改对的关键。 */
  const spanHint = (spanId: string): string => {
    const span = spanById.get((spanId ?? "").trim().toUpperCase());
    return span
      ? `；你标注的 [${span.id}] 原文是「${span.text.slice(0, 60)}」，请直接从里面复制连续字符`
      : "";
  };

  const noteSpan = (label: string, spanId: string, match: EvidenceMatch) => {
    if (spanCheck(spanId, match) === false) spanMismatches.push(label);
  };

  const entities = dedupeBy(draft.entities, (item) => normalizeForMatch(item.name)).map(
    (item, position) => {
      const name = item.name.trim();
      const bucket = begin("entities");
      const match = locateEvidence(index, item.evidence, tolerance);
      const groundedName = nameGrounded(name);
      const verified = match.verified && groundedName;

      if (verified) {
        pass(bucket);
        noteSpan(`实体「${name}」`, item.span, match);
      } else if (!match.verified) {
        unverified.push(
          `实体「${name}」：${explainMiss(match, item.evidence)}${spanHint(item.span)}`,
        );
      } else {
        unverified.push(
          `实体「${name}」：evidence 能在原文定位，但名称本身在原文中找不到，疑似改写或杜撰名称`,
        );
      }

      return {
        id: `e${position + 1}`,
        name,
        type: item.type,
        role: item.role.trim(),
        evidence: item.evidence.trim(),
        verified,
      };
    },
  );

  const timeline = dedupeBy(draft.timeline, (item) => normalizeForMatch(item.event)).map(
    (item, position) => {
      const label = item.event.trim().slice(0, 24);
      const bucket = begin("timeline");
      const match = locateEvidence(index, item.evidence, tolerance);
      if (match.verified) {
        pass(bucket);
        noteSpan(`时间线「${label}」`, item.span, match);
      } else {
        unverified.push(
          `时间线「${label}」：${explainMiss(match, item.evidence)}${spanHint(item.span)}`,
        );
      }

      // 时间本身不在原文里属于「时间幻觉」，但事件本身有证据时不因此判死
      const time = item.time.trim();
      if (time && match.verified && !index.norm.includes(normalizeForMatch(time))) {
        warnings.push(
          `时间线「${label}」的时间「${time}」在原文中找不到，已保留但请核对（时间线容易成为幻觉入口）。`,
        );
      }

      return {
        id: `t${position + 1}`,
        time,
        event: item.event.trim(),
        evidence: item.evidence.trim(),
        verified: match.verified,
      };
    },
  );

  /* 数字类事实：原文找不到数字 → 直接剔除；数字在原文但证据对不上 → 保留但标记不可核对 */
  const numbers = dedupeBy(
    draft.numbers,
    (item) => `${normalizeForMatch(item.value)}|${normalizeForMatch(item.unit)}`,
  )
    .map((item, position) => {
      const label = `${item.value}${item.unit}`.trim();
      const bucket = begin("numbers");
      const match = locateEvidence(index, item.evidence, tolerance);
      const grounded = numberGrounded(index, item.value, item.unit);

      if (!grounded) {
        dropped.push(`数字「${label}」在原文中找不到对应数字，已剔除（防止幻觉数字进入故事）。`);
        return null;
      }

      // span 先行的关键约束：数字要出现在证据区间附近，而不是「全文某处出现过」
      const nearSpan = numberNearSpan(index, item.value, item.unit, match.span);
      const verified = match.verified && nearSpan;
      if (verified) {
        pass(bucket);
        noteSpan(`数字「${label}」`, item.span, match);
      } else if (!match.verified) {
        unverified.push(
          `数字「${label}」：${explainMiss(match, item.evidence)}${spanHint(item.span)}（数字本身在原文存在，但证据语境对不上）`,
        );
      } else {
        unverified.push(
          `数字「${label}」：引文能定位，但引文前后 ${NUMBER_NEAR_RADIUS} 字内没有这个数字，说明数字被挪到了别的语境`,
        );
      }

      return {
        id: `n${position + 1}`,
        value: item.value.trim(),
        unit: item.unit.trim(),
        meaning: item.meaning.trim(),
        evidence: item.evidence.trim(),
        verified,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const causal_links = draft.causal_links.map((item, position) => {
    const bucket = begin("causal_links");
    const match = locateEvidence(index, item.evidence, tolerance);
    const label = `因果「${item.cause.trim().slice(0, 20)} → ${item.effect.trim().slice(0, 20)}」`;
    if (match.verified) {
      pass(bucket);
      noteSpan(label, item.span, match);
    } else {
      unverified.push(`${label}：${explainMiss(match, item.evidence)}${spanHint(item.span)}`);
    }
    return {
      id: `c${position + 1}`,
      cause: item.cause.trim(),
      effect: item.effect.trim(),
      evidence: item.evidence.trim(),
      verified: match.verified,
    };
  });

  const disputes = draft.disputes.map((item, position) => {
    const topic = item.topic.trim();
    const bucket = begin("disputes");
    const match = locateEvidence(index, item.evidence, tolerance);
    const positions = item.positions.map((text) => text.trim()).filter(Boolean);

    // 立场要求是原文引述：定位不到就说明模型在替某一方「编台词」
    const ungroundedPositions = positions.filter(
      (text) => !locateEvidence(index, text, tolerance).verified,
    );
    if (match.verified && ungroundedPositions.length > 0) {
      warnings.push(
        `争议「${topic.slice(0, 20)}」有 ${ungroundedPositions.length} 条立场引述在原文中定位不到，可能是模型改写的：${ungroundedPositions
          .slice(0, 3)
          .map((text) => `「${text.slice(0, 30)}」`)
          .join("、")}`,
      );
    }

    if (match.verified) {
      pass(bucket);
      noteSpan(`争议「${topic.slice(0, 20)}」`, item.span, match);
    } else {
      unverified.push(
        `争议「${topic.slice(0, 20)}」：${explainMiss(match, item.evidence)}${spanHint(item.span)}`,
      );
    }

    return {
      id: `d${position + 1}`,
      topic,
      positions,
      evidence: item.evidence.trim(),
      verified: match.verified,
    };
  });

  const coverage = stats.total === 0 ? 0 : stats.verified / stats.total;
  if (stats.total > 0 && coverage < 0.7) {
    const weakCategories = Object.entries(byCategory)
      .filter(([, value]) => value.total > 0 && value.verified / value.total < 0.7)
      .map(([key, value]) => `${CATEGORY_LABELS[key] ?? key} ${value.verified}/${value.total}`)
      .join("、");
    warnings.push(
      `证据定位率仅 ${Math.round(coverage * 100)}%，说明模型对原文有改写或补全${
        weakCategories ? `（${weakCategories}）` : ""
      }，请重点核对标黄条目。`,
    );
  }
  if (dropped.length > 0) {
    warnings.push(`已剔除 ${dropped.length} 条原文中找不到对应数字的「数字事实」。`);
  }
  if (spanMismatches.length > 0) {
    warnings.push(
      `${spanMismatches.length} 条事实标注的 span 与实际证据位置不一致（${spanMismatches
        .slice(0, 4)
        .join("、")}）：证据本身能对齐，但说明模型没有真正「先锁定片段再复制」。`,
    );
  }

  return {
    facts: {
      headline: draft.headline.trim(),
      core_event: draft.core_event.trim(),
      entities,
      timeline,
      numbers,
      causal_links,
      disputes,
      uncertain: draft.uncertain.map((item) => item.trim()).filter(Boolean),
      grounding: {
        total: stats.total,
        verified: stats.verified,
        coverage: Math.round(coverage * 100) / 100,
        unverified,
        warnings,
      },
    },
    unverifiedEvidence: unverified,
    dropped,
    stats: {
      total: stats.total,
      verified: stats.verified,
      coverage: Math.round(coverage * 100) / 100,
      byCategory,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 生成阶段的「可信事实」视图
 * ------------------------------------------------------------------ */

export type TrustedFacts = {
  facts: ExtractedFacts;
  /** 剔除说明，写进生成告警，避免用户以为事实突然变少了 */
  notes: string[];
};

/**
 * 把定位失败的事实挡在生成之外（难点 1 与难点 2 的接口）。
 *
 * 规则：
 *   - 某分类里既有可信条目又有不可信条目 → 只把可信条目交给模型；
 *   - 整个分类都不可信 → 全部保留（否则故事没有素材），并明确告警。
 * 返回的是新对象，extracted_facts 原样保留在最终输出里，界面照旧能标黄。
 */
export function pickVerifiedFacts(facts: ExtractedFacts): TrustedFacts {
  const notes: string[] = [];

  const pick = <T extends { verified: boolean }>(items: T[], label: string, describe: (item: T) => string): T[] => {
    if (items.length === 0) return items;
    const trusted = items.filter((item) => item.verified);
    if (trusted.length === 0) {
      notes.push(`${label}全部 ${items.length} 条都未通过原文定位，生成阶段仍会使用，但可信度低。`);
      return items;
    }
    const removed = items.filter((item) => !item.verified);
    if (removed.length > 0) {
      notes.push(
        `${label}剔除 ${removed.length} 条未通过原文定位的条目：${removed
          .slice(0, 4)
          .map(describe)
          .join("、")}`,
      );
    }
    return trusted;
  };

  const trusted: ExtractedFacts = {
    ...facts,
    entities: pick(facts.entities, "实体", (item) => item.name),
    timeline: pick(facts.timeline, "时间线", (item) => item.event.slice(0, 18)),
    numbers: pick(facts.numbers, "数字", (item) => `${item.value}${item.unit}`),
    causal_links: pick(facts.causal_links, "因果", (item) => `${item.cause} → ${item.effect}`.slice(0, 30)),
    disputes: pick(facts.disputes, "争议", (item) => item.topic.slice(0, 18)),
  };

  return { facts: trusted, notes };
}

/* ------------------------------------------------------------------ *
 * 生成阶段的「必须保留的原文短语」（span 先行的输出侧）
 * ------------------------------------------------------------------ */

function cutAtBreak(text: string): string {
  const lastBreak = Math.max(text.lastIndexOf("，"), text.lastIndexOf("、"), text.lastIndexOf("；"));
  return lastBreak >= 8 ? text.slice(0, lastBreak + 1) : text;
}

/** 截短到适合朗读的长度；keep 指定必须留在短语里的片段（通常是数字）。 */
function trimPhrase(text: string, max = 26, keep = ""): string {
  const clean = text
    .trim()
    .replace(/^[，,、；;：:]+/, "")
    .replace(/[，,、；;：:]+$/, "");
  if (clean.length <= max) return clean;
  const prefix = cutAtBreak(clean.slice(0, max));
  if (!keep || normalizeForMatch(prefix).includes(keep)) return prefix;
  const suffix = clean.slice(clean.length - max);
  return normalizeForMatch(suffix).includes(keep) ? suffix : prefix;
}

/** 从证据里挑出包含该数字的那一小句（按标点切，保证仍是原文连续子串）。 */
function clauseWithNumber(evidence: string, value: string, unit: string): {
  clause: string;
  form: string;
} {
  const forms = numberForms(value, unit).filter(Boolean);
  const parts = evidence.split(/(?<=[，,、；;])/);
  const hit = parts.find((part) =>
    forms.some((form) => normalizeForMatch(part).includes(form)),
  );
  const clause = (hit ?? evidence).trim();
  const form = forms.find((item) => normalizeForMatch(clause).includes(item)) ?? "";
  return { clause, form };
}

/**
 * 挑出「必须原样出现在故事里」的原文关键短语（高保真生成用）。
 *
 * 只取 verified 的事实，且短语本身就是原文的连续子串（截断也只在标点处或尾部截），
 * 所以要求故事里出现它是合理的 —— 不会逼模型编造原文没有的说法。
 */
export function pickKeyPhrases(facts: ExtractedFacts, limit = 10): string[] {
  const out: string[] = [];
  const push = (text: string, keep = "") => {
    const phrase = trimPhrase(text, 26, keep);
    if (phrase.length < 6) return;
    if (out.some((item) => item.includes(phrase) || phrase.includes(item))) return;
    out.push(phrase);
  };

  for (const item of facts.numbers) {
    if (!item.verified) continue;
    const { clause, form } = clauseWithNumber(item.evidence, item.value, item.unit);
    push(clause, form);
  }
  for (const item of facts.timeline) {
    if (item.verified) push(item.evidence);
  }
  for (const item of facts.causal_links) {
    if (item.verified) push(item.evidence);
  }

  return out.slice(0, limit);
}
