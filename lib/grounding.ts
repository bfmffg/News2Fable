import type { ExtractedFacts, FactDraft } from "@/lib/types";

/**
 * 难点 1「事实抽取的准确性与稳定性」的第二道防线 —— 逐字片段（verbatim span）对齐。
 *
 * 提示词只能「要求」模型只抄原文，但模型仍会顺手改写、拼接或补全。
 * 早期版本用 bigram 覆盖率判断 evidence 是否可信，问题是：
 *   - 只要用词相近就算过，「把两句话合成一句」也能拿到 0.85；
 *   - 只给出一个比例，说不清「错在哪」，重抽时模型仍然不知道该怎么改。
 *
 * 现在改成 span 对齐（参考 verbatim-rag / Evidence-Grounded-RAG 的做法）：
 *   1. 把正文归一化（NFKC + 去标点/空白），同时保留「归一化下标 → 原文下标」的映射；
 *   2. evidence 先在归一化正文里找逐字命中（exact）；
 *   3. 找不到就用 4-gram 锚点定位候选起点，在候选窗口上做有界编辑距离对齐（aligned）：
 *      允许少量标点/空格/错别字（≤8% 且不超过 6 个编辑），但不接受改写；
 *   4. 仍然不过就判 unverified，并把「原文最接近的片段」一起带出去 ——
 *      这既让界面能解释，也让重抽提示词能直接告诉模型「原文其实这么写」。
 *
 * 归一化坐标 → 原文坐标的映射还让「数字是否出现在证据语境里」可以精确判断，
 * 而不是像以前那样「数字只要在全文出现过就算」。
 */

/** 占位符：模型没找到原文时的偷懒写法（注意别把「战略」这类正常词判进来）。 */
const PLACEHOLDER = /(……|\.\.\.|原文未|未提及|无明确|不详|此处省略|（略）|\(略\))/;

/** 归一化后短于该长度的引文只接受逐字命中（「中国」这类词太容易假阳性）。 */
const MIN_QUOTE = 4;
/** 短于该长度的引文不做模糊对齐，避免误判。 */
const STRICT_QUOTE = 8;
/** 对齐允许的最大编辑比例（相对引文长度）。 */
const ALIGN_TOLERANCE = 0.08;
/** 对齐允许的绝对编辑数上限，防止长引文容忍过度改写。 */
const ALIGN_MAX_EDITS = 6;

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
  /** exact=逐字命中；aligned=允许微小差异的窗口对齐；none=定位不到 */
  method: "exact" | "aligned" | "none";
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

export function locateEvidence(index: ArticleIndex, evidence: string): EvidenceMatch {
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

  const alignment = alignEvidence(index.norm, needle);
  if (!alignment) {
    const hint = closestHint(index.norm, needle);
    return {
      ...base,
      weak,
      closest: hint ? snippetOf(index, hint.start, hint.start + hint.length) : undefined,
    };
  }

  const closest = snippetOf(index, alignment.start, alignment.start + alignment.length);
  const allowedEdits = Math.min(
    ALIGN_MAX_EDITS,
    Math.max(1, Math.floor(needle.length * ALIGN_TOLERANCE)),
  );
  const verified = alignment.distance <= allowedEdits && alignment.similarity >= 0.9;

  return {
    verified,
    method: verified ? "aligned" : "none",
    similarity: Math.max(0, Math.min(1, alignment.similarity)),
    edits: alignment.distance,
    weak,
    span: [alignment.start, alignment.start + alignment.length],
    closest,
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
 * 数字
 * ------------------------------------------------------------------ */

/** 数字在原文/故事里可能出现的等价写法：归一化数字、中文数字、百分之… */
export function numberForms(value: string, unit = ""): string[] {
  const forms = new Set<string>();
  const norm = normalizeForMatch(value);
  if (norm) forms.add(norm);

  const pure = value.trim();
  if (!/^\d{1,4}$/.test(pure)) return [...forms].filter(Boolean);

  const numeric = Number(pure);
  const chinese = chineseInteger(numeric);
  if (!chinese) return [...forms].filter(Boolean);

  const unitNorm = normalizeForMatch(unit);
  const isPercent = /[%％]/.test(unit) || /[%％]/.test(value);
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
    forms.add(`百分之${pure}`);
  }
  return [...forms].filter(Boolean);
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

export function verifyDraft(draft: FactDraft, articleContent: string): VerifyResult {
  const index = buildArticleIndex(articleContent);
  const unverified: string[] = [];
  const dropped: string[] = [];
  const warnings: string[] = [];
  const byCategory: Record<string, { total: number; verified: number }> = {};
  const stats = { total: 0, verified: 0 };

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

  const entities = dedupeBy(draft.entities, (item) => normalizeForMatch(item.name)).map(
    (item, position) => {
      const name = item.name.trim();
      const bucket = begin("entities");
      const match = locateEvidence(index, item.evidence);
      const groundedName = nameGrounded(name);
      const verified = match.verified && groundedName;

      if (verified) {
        pass(bucket);
      } else if (!match.verified) {
        unverified.push(`实体「${name}」：${explainMiss(match, item.evidence)}`);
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
      const match = locateEvidence(index, item.evidence);
      if (match.verified) pass(bucket);
      else unverified.push(`时间线「${label}」：${explainMiss(match, item.evidence)}`);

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
      const match = locateEvidence(index, item.evidence);
      const grounded = numberGrounded(index, item.value, item.unit);
      const inEvidence = numberForms(item.value, item.unit).some((form) =>
        normalizeForMatch(item.evidence).includes(form),
      );

      if (!grounded) {
        dropped.push(`数字「${label}」在原文中找不到对应数字，已剔除（防止幻觉数字进入故事）。`);
        return null;
      }

      const verified = match.verified && inEvidence;
      if (verified) {
        pass(bucket);
      } else if (!match.verified) {
        unverified.push(
          `数字「${label}」：${explainMiss(match, item.evidence)}（数字本身在原文存在，但证据语境对不上）`,
        );
      } else {
        unverified.push(
          `数字「${label}」：引文能定位，但引文里没有这个数字，说明数字被挪到了别的语境`,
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
    const match = locateEvidence(index, item.evidence);
    if (match.verified) pass(bucket);
    else
      unverified.push(
        `因果「${item.cause.trim().slice(0, 20)} → ${item.effect.trim().slice(0, 20)}」：${explainMiss(
          match,
          item.evidence,
        )}`,
      );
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
    const match = locateEvidence(index, item.evidence);
    const positions = item.positions.map((text) => text.trim()).filter(Boolean);

    // 立场要求是原文引述：定位不到就说明模型在替某一方「编台词」
    const ungroundedPositions = positions.filter((text) => !locateEvidence(index, text).verified);
    if (match.verified && ungroundedPositions.length > 0) {
      warnings.push(
        `争议「${topic.slice(0, 20)}」有 ${ungroundedPositions.length} 条立场引述在原文中定位不到，可能是模型改写的：${ungroundedPositions
          .slice(0, 3)
          .map((text) => `「${text.slice(0, 30)}」`)
          .join("、")}`,
      );
    }

    if (match.verified) pass(bucket);
    else unverified.push(`争议「${topic.slice(0, 20)}」：${explainMiss(match, item.evidence)}`);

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
