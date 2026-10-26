import type { FidelityPolicy } from "@/lib/fidelity";
import {
  buildArticleIndex,
  coverageRatio,
  entityNameForms,
  normalizeForMatch,
  numberCore,
  numberForms,
  phraseUsage,
  pickKeyPhrases,
  toleranceForFidelity,
  type ArticleIndex,
} from "@/lib/grounding";
import type {
  CheckStatus,
  ConsistencyIssue,
  FactCheckItem,
  FactCheckReport,
  ExtractedFacts,
  GenerationMode,
  JudgeResult,
  StoryStructure,
} from "@/lib/types";

/**
 * 难点 2 + 4 的验收环节：生成之后，把「抽取的事实」和「最终故事」做一次机械对照。
 *
 * 这里是确定性检查，不依赖模型，因此每次生成都会跑、结果可复现。
 * 这一版重点加强了 ConStory-Checker 最关心的两类失真：
 *
 *   ① 因果消失 / 因果不成立：原文写了 A 导致 B，故事里只写了 A 和 B，甚至写反；
 *   ② 实体行为矛盾：原文说「馆方拒绝延长」，故事写成「馆方同意延长」。
 *
 * 做法是把检查从「覆盖率够不够」升级成「状态判定」：
 *   因果分 linked / unlinked / half / missing 四态，只有 linked 才拿满分；
 *   实体行为靠「极性词 + 否定词」做确定性对撞，命中就给出原文与故事的原句对照。
 *
 * 所有失败都会写进 report.issues（结构化：哪条事实 / 故事哪句 / 怎么改），
 * 自动重写直接消费这份清单，而不是拿到一句「覆盖不足」自己猜。
 */

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 新闻腔词表：命中即说明故事还停留在「新闻摘要换皮」。 */
const BANNED_PHRASES = [
  "据悉",
  "记者",
  "报道称",
  "据了解",
  "采访",
  "新闻稿",
  "编者按",
  "通讯员",
  "截至发稿",
  "新闻发布会",
];

/** 比单词更隐蔽的新闻腔：转述口吻、时间套语、条列式总结。 */
const NEWS_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "新闻时间套语", pattern: /(近日|日前|昨日电)/ },
  { label: "转述口吻", pattern: /(据[\u4e00-\u9fa5]{1,8}(报道|消息|介绍)|相关负责人(表示|介绍|称)|有关部门(表示|介绍|称))/ },
  { label: "条列式总结", pattern: /([①②③④⑤]|首先[，,][\s\S]{0,120}其次)/ },
  { label: "公文腔", pattern: /(高度重视|作出指示|贯彻落实|专项部署|进一步加强)/ },
];

/** 因果连接词：两边事实都在、但没有这类词，说明「因果链」没写出来。 */
const CAUSAL_CONNECTORS = [
  "因为",
  "所以",
  "因此",
  "于是",
  "导致",
  "结果",
  "为了",
  "才",
  "使得",
  "促成",
  "以致",
  "从而",
];

/**
 * 行为极性词对：用于发现「故事把原文的行为写反了」。
 * 只收新闻里高频、方向明确的动词，宁缺毋滥 —— 误报会逼模型乱改。
 */
const OPPOSITE_PAIRS: [string, string][] = [
  ["增加", "减少"],
  ["上升", "下降"],
  ["提高", "降低"],
  ["扩大", "缩小"],
  ["延长", "缩短"],
  ["开放", "关闭"],
  ["启用", "停用"],
  ["恢复", "暂停"],
  ["支持", "反对"],
  ["赞成", "反对"],
  ["同意", "拒绝"],
  ["接受", "拒绝"],
  ["批准", "否决"],
  ["通过", "驳回"],
  ["承认", "否认"],
  ["允许", "禁止"],
  ["新增", "取消"],
  ["保留", "撤销"],
  ["上涨", "下跌"],
  ["盈利", "亏损"],
];

const POLARITY_WORDS = [...new Set(OPPOSITE_PAIRS.flat())];
const OPPOSITES: Record<string, string[]> = {};
for (const [left, right] of OPPOSITE_PAIRS) {
  (OPPOSITES[left] ??= []).push(right);
  (OPPOSITES[right] ??= []).push(left);
}

/** 否定词：紧贴在极性词前面时，把「延长」变成「没有延长」。 */
const NEGATION_BEFORE = /(不|没|没有|未|尚未|并未|无法|未能|拒绝|否认|禁止|暂停|停止)[^，。；！？]{0,6}$/;

const WEIGHTS: Record<string, number> = {
  numbers: 3,
  entities: 2,
  events: 3,
  // 因果与实体行为是本次加强的重点，权重提到 2（原来因果只有 1）
  causal: 2,
  behavior: 2,
  disputes: 2,
  // 映射理由必须能挂到已验证事实（新增检查）
  mapping: 2,
  tone: 1,
  structure: 1,
  phrases: 2,
  // 反向检查：故事里冒出原文根本没有的数字（改错单位/凭空编造）
  invented: 2,
  // 复读检查：小模型会陷入「同一句话重复几十遍」的死循环
  repetition: 3,
  grounding: 2,
};

/** 这些是「事实骨架」，任何一项 fail 都不该被文风分掩盖。 */
const HARD_CHECKS = new Set([
  "numbers",
  "entities",
  "events",
  "phrases",
  "causal",
  "behavior",
  "invented",
  "repetition",
]);

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function statusFromRatio(ratio: number, threshold: number): CheckStatus {
  if (ratio >= threshold) return "pass";
  if (ratio >= threshold * 0.6) return "warn";
  return "fail";
}

/**
 * 抽出「数字 + 单位」组合，用于反向发现编造/改错的数字。
 * 只认阿拉伯数字（中文数字写法千变万化，误报太多），单位取紧跟在后面那一个。
 * 例：「8 万亿元」→ 8万亿；「16.4%」→ 16.4%；「20 个」→ 20个；「8 万万元」→ 8万。
 */
const NUMBER_WITH_UNIT = /(\d+(?:\.\d+)?)(%|万亿|亿元|万人|万个|亿|万|千|个|年|月|日|天|小时|分钟|次|名|位|家|条|元)?/g;

function numberWithUnitTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(NUMBER_WITH_UNIT)) {
    tokens.add(`${match[1]}${match[2] ?? ""}`);
  }
  return tokens;
}

export type InventedNumber = {
  /** 故事里的写法，如「8万」 */
  token: string;
  /** 原文里有没有同一个数字（只是单位不同），用来区分「单位改错」和「凭空编造」 */
  valueExists: boolean;
};

/**
 * 故事里出现了、但原文根本没有的「数字 + 单位」。
 *
 * 关键点是**不能拿裸数字兜底**：原文「8 万亿元」被写成「8 万万元」时，
 * 数字核心 8 两边都有，光比数字会判成「没问题」，可量级差了一万倍。
 * 所以单位必须一起比；只有「故事写 20、原文写 20 个」这类纯写法差异才允许裸数字通过。
 */
function findInventedNumbers(story: string, articleText: string): InventedNumber[] {
  const source = numberWithUnitTokens(normalizeForMatch(articleText));
  const sourceValues = new Set([...source].map((token) => token.replace(/[^\d.]/g, "")));
  const invented: InventedNumber[] = [];
  const seen = new Set<string>();

  for (const match of normalizeForMatch(story).matchAll(NUMBER_WITH_UNIT)) {
    const token = `${match[1]}${match[2] ?? ""}`;
    if (seen.has(token)) continue;
    seen.add(token);
    if (source.has(token)) continue;
    const value = match[1];
    const valueExists = sourceValues.has(value);
    // 数字在原文有、只是单位写法不同（20 vs 20个）→ 放行；单位对不上 → 报出来
    if (valueExists && !match[2]) continue;
    invented.push({ token, valueExists });
  }
  return invented;
}

export type RepetitionStats = {
  /** 同一句话最多重复了几次 */
  maxRepeat: number;
  /** 重复句子占全部句子的比例 */
  repeatedRatio: number;
  /** 重复最多的那句（用于提示） */
  sample: string;
  sentenceCount: number;
};

/**
 * 复读检测：小模型（3B 尤其明显）会陷入「同一句话原样重复几十遍」的死循环，
 * 输出几万字但信息量为零。这种文本长度、段落数都正常，长度类检查完全看不出来，
 * 必须按句子去重比例单独判。
 */
export function repetitionStats(text: string): RepetitionStats {
  const sentences = text
    .split(/(?<=[。！？!?])/)
    .map((item) => item.replace(/\s+/g, "").trim())
    .filter((item) => item.length >= 6);
  if (sentences.length < 6) {
    return { maxRepeat: 1, repeatedRatio: 0, sample: "", sentenceCount: sentences.length };
  }
  const counts = new Map<string, number>();
  for (const sentence of sentences) counts.set(sentence, (counts.get(sentence) ?? 0) + 1);
  let maxRepeat = 0;
  let sample = "";
  for (const [sentence, count] of counts) {
    if (count > maxRepeat) {
      maxRepeat = count;
      sample = sentence;
    }
  }
  return {
    maxRepeat,
    repeatedRatio: 1 - counts.size / sentences.length,
    sample,
    sentenceCount: sentences.length,
  };
}

/**
 * 机械修正数字单位：故事写了原文没有的「数字+单位」，但同一个数字在原文里
 * 以另一种单位出现过（8 万万元 vs 8 万亿元）时，直接把单位换成原文的写法。
 *
 * 只做这一种「无歧义替换」：同一个数字在原文里必须只有一种单位，否则不动。
 * 这里不生成任何新内容 —— 数字对不上却又不确定该改成什么的，交给核查去报。
 */
export function repairNumberUnits(
  story: string,
  articleText: string,
): { text: string; changes: Array<{ from: string; to: string }> } {
  // 整段数字表达式（含连续量级）：8万万元 / 8万亿元 / 16.4% / 20个 / 2026年
  const expression = /\d+(?:\.\d+)?(?:万亿|亿元|万人|万个|亿|万|千|%|‰|个|年|月|日|天|小时|分钟|次|名|位|家|条|元)+/g;
  const articleExpressions = normalizeForMatch(articleText).match(expression) ?? [];

  const byValue = new Map<string, Set<string>>();
  for (const item of articleExpressions) {
    const value = item.match(/^\d+(?:\.\d+)?/)?.[0];
    if (!value) continue;
    const set = byValue.get(value) ?? new Set<string>();
    set.add(item);
    byValue.set(value, set);
  }

  const changes: Array<{ from: string; to: string }> = [];
  const text = story.replace(expression, (match) => {
    const value = match.match(/^\d+(?:\.\d+)?/)?.[0];
    if (!value) return match;
    const candidates = byValue.get(value);
    if (!candidates || candidates.size === 0) return match;
    // 同一数字在原文有多种写法（标题写「8万亿」、正文写「8万亿元」）时，
    // 只要它们互为前缀（差别只在尾部单位），就取最长的那个；否则不动，避免改出新错。
    const list = [...candidates].sort((a, b) => b.length - a.length);
    const target = list[0];
    if (!list.every((item) => target.startsWith(item) || item.startsWith(target))) return match;
    if (target === match) return match;
    changes.push({ from: match, to: target });
    return target;
  });

  return { text, changes };
}

function ratioScore(status: CheckStatus): number {
  if (status === "pass") return 1;
  if (status === "warn") return 0.55;
  return 0;
}

function eventThreshold(policy: FidelityPolicy): number {
  if (policy.band === "high") return 0.5;
  if (policy.band === "medium") return 0.42;
  return 0.3;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function paragraphsOf(text: string): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 摘录成一句话，用于 issues 里的「故事中的哪部分」。 */
function quote(text: string, max = 34): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

/**
 * 实体在故事里的所有可能叫法（全名、简称、职务、指代）。
 * 具体规则在 grounding.entityNameForms 里，这里只做一层收口，保证两处检查口径一致。
 * `anaphora=false` 用于「它做了什么」这类判断，避免指代词串到别的实体头上。
 */
function nameVariants(
  entity: { name: string; type: string; role: string; evidence: string },
  anaphora = true,
): string[] {
  return entityNameForms({
    name: entity.name,
    type: entity.type,
    text: `${entity.role} ${entity.evidence}`,
    anaphora,
  });
}

/**
 * 事件里的中文数字锚点（「延长开放两小时」↔「久了两个小时」）。
 * 「一」「十」在中文里几乎无处不在，单独出现不足以作为锚点，直接忽略。
 */
function chineseNumeralAnchors(event: string): string[] {
  const out: string[] = [];
  for (const token of event.match(/[一二三四五六七八九十百千万两]+/g) ?? []) {
    if (token.length >= 2) {
      out.push(token);
      continue;
    }
    if (token === "一" || token === "十") continue;
    out.push(token);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 故事侧定位：句子 / 段落 / 实体邻域
 * ------------------------------------------------------------------ */

type StorySentence = { text: string; norm: string; paragraph: number };

function sentencesOf(text: string): StorySentence[] {
  const out: StorySentence[] = [];
  text.split(/\n+/).forEach((paragraph, index) => {
    for (const piece of paragraph.split(/(?<=[。！？!?；;])/)) {
      const clean = piece.trim();
      if (!clean) continue;
      out.push({ text: clean, norm: normalizeForMatch(clean), paragraph: index + 1 });
    }
  });
  return out;
}

/** 找出与某条事实最接近的故事原句 —— 用来回答「故事里的哪一部分」。 */
function closestSentence(
  sentences: StorySentence[],
  needleNorm: string,
): { text: string; ratio: number; paragraph: number } {
  let best = { text: "", ratio: 0, paragraph: 0 };
  for (const sentence of sentences) {
    const ratio = coverageRatio(sentence.norm, needleNorm);
    if (ratio > best.ratio) {
      best = { text: sentence.text, ratio, paragraph: sentence.paragraph };
    }
  }
  return best;
}

type StoryContext = { text: string; paragraph: number };

/**
 * 取实体每次出现时的「上下文」——优先取它所在的分句，分句太短再退到整句。
 *
 * 这一步是行为检查不误报的关键：如果只看 ±N 字的窗口，
 * 「…家长希望延长…馆方表示无法延长…」会把家长的诉求算到馆方头上，直接判成矛盾。
 */
function contextsAround(index: ArticleIndex, needle: string): StoryContext[] {
  if (!needle) return [];
  const out: StoryContext[] = [];
  let from = 0;
  let hits = 0;
  while (hits < 6) {
    const at = index.norm.indexOf(needle, from);
    if (at < 0) break;
    out.push(contextAt(index, at));
    from = at + needle.length;
    hits += 1;
  }
  return out;
}

function contextAt(index: ArticleIndex, normAt: number): StoryContext {
  const raw = index.raw;
  const rawAt = index.map[normAt] ?? 0;

  let sentenceStart = rawAt;
  while (sentenceStart > 0 && !/[。！？!?；;\n]/.test(raw[sentenceStart - 1])) sentenceStart -= 1;
  let sentenceEnd = rawAt;
  while (sentenceEnd < raw.length && !/[。！？!?；;\n]/.test(raw[sentenceEnd])) sentenceEnd += 1;
  const sentence = raw.slice(sentenceStart, sentenceEnd);
  const offset = rawAt - sentenceStart;

  let clauseStart = 0;
  for (let i = offset - 1; i >= 0; i -= 1) {
    if (/[，,、：:]/.test(sentence[i])) {
      clauseStart = i + 1;
      break;
    }
  }
  let clauseEnd = sentence.length;
  for (let i = offset; i < sentence.length; i += 1) {
    if (/[，,、：:]/.test(sentence[i])) {
      clauseEnd = i;
      break;
    }
  }

  const clause = sentence.slice(clauseStart, clauseEnd).trim();
  const text = clause.length >= 10 ? clause : sentence.trim();
  return { text, paragraph: raw.slice(0, sentenceStart).split(/\n+/).length };
}

/* ------------------------------------------------------------------ *
 * 行为极性对撞
 * ------------------------------------------------------------------ */

type PolarityHit = { word: string; negated: boolean };

/** 找出文本里出现的极性词，并判断它前面有没有否定词。 */
function polarityIn(text: string): PolarityHit[] {
  const out: PolarityHit[] = [];
  for (const word of POLARITY_WORDS) {
    let at = text.indexOf(word);
    while (at >= 0) {
      const before = text.slice(Math.max(0, at - 10), at);
      out.push({ word, negated: NEGATION_BEFORE.test(before) });
      at = text.indexOf(word, at + word.length);
    }
  }
  return out;
}

/**
 * 把「事实里的行为」和「故事里同一实体的行为」做对撞。
 *
 * 两类矛盾：
 *   ① 同一个词被加了否定（原文「延长」→ 故事「没有延长」）；
 *   ② 换成了反义词（原文「延长」→ 故事「缩短」）。
 * 若原文同一组反义词都出现过（说明原文本身在对比），跳过该组，避免误报。
 */
function behaviorConflicts(factText: string, windowText: string): string[] {
  const factHits = polarityIn(factText);
  if (factHits.length === 0) return [];

  const storyHits = polarityIn(windowText);
  if (storyHits.length === 0) return [];

  const excluded = new Set<string>();
  for (const [left, right] of OPPOSITE_PAIRS) {
    if (factText.includes(left) && factText.includes(right)) {
      excluded.add(left);
      excluded.add(right);
    }
  }

  const conflicts: string[] = [];
  for (const fact of factHits) {
    if (excluded.has(fact.word)) continue;

    // ① 同词否定状态不同
    for (const story of storyHits) {
      if (story.word !== fact.word) continue;
      if (story.negated !== fact.negated) {
        conflicts.push(
          `原文是「${fact.negated ? "没有" : ""}${fact.word}」，故事写成「${story.negated ? "没有" : ""}${story.word}」`,
        );
      }
    }

    // ② 换成反义词（原文是否定时语义太含糊，跳过）
    if (fact.negated) continue;
    for (const opposite of OPPOSITES[fact.word] ?? []) {
      const hit = storyHits.find((item) => item.word === opposite && !item.negated);
      if (hit) conflicts.push(`原文是「${fact.word}」，故事写成「${hit.word}」`);
    }
  }

  return [...new Set(conflicts)];
}

/* ------------------------------------------------------------------ *
 * 主检查
 * ------------------------------------------------------------------ */

export function checkConsistency(input: {
  facts: ExtractedFacts;
  structure: Pick<StoryStructure, "beginning" | "conflict" | "resolution" | "moral" | "character_mapping">;
  fullStory: string;
  policy: FidelityPolicy;
  mode: GenerationMode;
  /** 原文（标题 + 正文）。不给就退回到 facts 里的证据拼一份，检查会变严但不会失效 */
  articleText?: string;
}): FactCheckReport {
  const { facts, structure, policy, mode } = input;
  const fullStory = input.fullStory.trim();
  const storyNorm = normalizeForMatch(fullStory);
  const storyIndex = buildArticleIndex(fullStory);
  const paragraphs = paragraphsOf(fullStory);
  const paragraphNorms = paragraphs.map((paragraph) => normalizeForMatch(paragraph));
  const sentences = sentencesOf(fullStory);
  const checks: FactCheckItem[] = [];
  const issues: ConsistencyIssue[] = [];

  /** 高保真更严格：同一个失败项在不同档位下的严重度不同。 */
  const strict = policy.fidelity >= 90;

  /** 未通过原文定位的事实不计入硬性要求，但要在 detail 里说明，避免用户以为检查漏了。 */
  const skipNote = (skipped: number, label: string) =>
    skipped > 0 ? `；另有 ${skipped} 条${label}未通过原文定位，未计入` : "";

  /* 原文参考文本：数字/实体等「原文里有没有」的判断都基于它 */
  const referenceText =
    input.articleText?.trim() ||
    [facts.core_event, ...facts.entities.map((e) => e.evidence), ...facts.numbers.map((n) => n.evidence)].join("\n");

  /* 1. 数字：逐字策略必须出现阿拉伯数字；解释/意象策略允许中文写法与映射回指 */
  const trustedNumbers = facts.numbers.filter((item) => item.verified);
  const numberMissing: string[] = [];
  for (const item of trustedNumbers) {
    const label = `${item.value}${item.unit}`.trim();
    const forms = numberForms(item.value, item.unit);
    // 高保真要求「写法接近原文」，所以逐字比对时用的是去掉「约/近/多」之后的核心数字；
    // 中文↔阿拉伯的等价转换由 forms 承担，只在 explained / symbolic 策略下才放开。
    const primary = numberCore(item.value);
    const strictHit = primary.length > 0 && storyNorm.includes(primary);
    const anyHit = strictHit || forms.some((form) => form && storyNorm.includes(form));

    // 低保真允许把数字变成意象：映射理由里提到该数字也算可回指
    const mapped = structure.character_mapping.some((mapping) => {
      const hay = normalizeForMatch(`${mapping.description}${mapping.interest}${mapping.fable_role}`);
      return forms.some((form) => form && hay.includes(form));
    });

    const hit = policy.numberPolicy === "verbatim" ? strictHit : anyHit || mapped;
    if (!hit) {
      numberMissing.push(
        policy.numberPolicy === "verbatim" ? `${label}（须逐字出现）` : `${label}（可写中文，但不能省）`,
      );
      // 数字没写进故事时，指一句「最接近的相关句子」，让模型知道该往哪段补
      const near = closestSentence(sentences, normalizeForMatch(item.meaning || item.value));
      issues.push({
        check: "numbers",
        kind: "missing",
        severity: "fail",
        fact: `数字「${label}」${item.meaning ? `（原文指：${item.meaning}）` : ""}`,
        story: near.text ? `最接近的是第 ${near.paragraph} 段「${quote(near.text)}」` : "",
        hint:
          policy.numberPolicy === "verbatim"
            ? `把「${label}」原样写回故事，不能写成「很多」「不少」。`
            : `把「${label}」写回故事（可以写成中文数字，但不能省掉）。`,
      });
    }
  }
  const numberRatio =
    trustedNumbers.length === 0 ? 1 : 1 - numberMissing.length / trustedNumbers.length;
  const numberThreshold =
    policy.numberPolicy === "verbatim" ? 1 : policy.numberPolicy === "explained" ? 0.6 : 0.34;
  // 「原文明显有数字，但一条都没抽到」时不能算通过 —— 那只是没得核对，
  // 否则界面会出现「数字保真 ✅ / 原文没有可核查数字」这种误导性的满分。
  const articleHasDigits = /\d/.test(referenceText);
  const numbersUntested = trustedNumbers.length === 0 && articleHasDigits;
  checks.push({
    id: "numbers",
    label: "数字保真",
    status: numbersUntested
      ? "warn"
      : trustedNumbers.length === 0
        ? "pass"
        : statusFromRatio(numberRatio, numberThreshold),
    detail: numbersUntested
      ? "原文里明明有数字，但本次没有抽出可核对的数字，这项检查没有生效（不是「数字都对」）。"
      : trustedNumbers.length === 0
        ? facts.numbers.length > 0
          ? "原文数字均未通过定位，本次不作为硬性要求"
          : "原文没有可核查数字"
        : `${trustedNumbers.length - numberMissing.length}/${trustedNumbers.length} 个关键数字在故事中可找到（策略要求 ${percent(numberThreshold)}）${skipNote(facts.numbers.length - trustedNumbers.length, "数字")}`,
    ratio: numberRatio,
    missing: numberMissing,
  });

  /* 1b. 反向检查：故事里出现了原文根本没有的「数字 + 单位」。
   * 「数字必须出现」管不住「单位被改错」——原文「8 万亿元」被写成「8 万万元」，
   * 数字核心 8 明明在，但量级差了一万倍。这里按 数字+单位 成对比较，
   * 只要故事里的组合在原文里找不到，就说明模型改错或编造了。 */
  const invented = findInventedNumbers(fullStory, referenceText);
  checks.push({
    id: "invented",
    label: "数字无编造",
    // 编造数字一律判 fail：单位写错会被 repairNumberUnits 机械修掉，
    // 能走到这里的都是原文真的没有的数字（如凭空写的「增长30%」），不该只给警告。
    status: invented.length === 0 ? "pass" : "fail",
    detail:
      invented.length === 0
        ? "故事里的数字都能在原文找到对应"
        : `故事里有 ${invented.length} 个数字在原文中找不到：${invented
            .slice(0, 4)
            .map((item) => item.token)
            .join("、")}`,
    ratio: invented.length === 0 ? 1 : Math.max(0, 1 - invented.length * 0.34),
    missing: invented.map((item) => item.token),
  });
  for (const item of invented.slice(0, 4)) {
    const near = closestSentence(sentences, normalizeForMatch(item.token));
    issues.push({
      check: "invented",
      kind: "invented",
      severity: "fail",
      fact: item.valueExists
        ? `原文有数字 ${item.token.replace(/[^\d.]/g, "")}，但没有「${item.token}」这个单位组合（量级可能被改错）`
        : `原文中不存在「${item.token}」这个数字`,
      story: near.text ? `第 ${near.paragraph} 段「${quote(near.text)}」` : "",
      hint: "删掉这个数字，或改成原文里真实出现的数字（数字和单位都要和原文一致）。",
    });
  }

  /* 2. 实体出场：要么真名出现，要么映射出的角色名在正文里真的演了戏 */
  const trustedEntities = facts.entities.filter((item) => item.verified);
  const entityMissing: string[] = [];
  for (const entity of trustedEntities) {
    const variants = nameVariants(entity);
    const direct = variants.some((name) => storyNorm.includes(name));
    const mapping = structure.character_mapping.find((item) => {
      const real = normalizeForMatch(item.real_entity);
      return real.length > 0 && variants.some((name) => real.includes(name) || name.includes(real));
    });
    const roleShown = mapping ? storyNorm.includes(normalizeForMatch(mapping.fable_role)) : false;

    if (direct || roleShown) continue;
    entityMissing.push(
      mapping
        ? `${entity.name}（已映射为「${mapping.fable_role}」，但正文没让这个角色出场）`
        : `${entity.name}（没有映射，也没有在正文出现）`,
    );
    issues.push({
      check: "entities",
      kind: "missing",
      severity: "warn",
      fact: `实体「${entity.name}」${entity.role ? `（原文中它${entity.role}）` : ""}`,
      story: (() => {
        const near = closestSentence(sentences, normalizeForMatch(entity.role || entity.name));
        return near.text ? `最接近的是第 ${near.paragraph} 段「${quote(near.text)}」` : "";
      })(),
      hint: mapping
        ? `让「${mapping.fable_role}」在正文里真的出场并做一件原文里写过的事，不要只在角色表里提一句。`
        : "让它以真名或对应角色出场，并做一件原文里写过的事。",
    });
  }
  const entityRatio =
    trustedEntities.length === 0 ? 1 : 1 - entityMissing.length / trustedEntities.length;
  checks.push({
    id: "entities",
    label: "实体出场",
    status:
      trustedEntities.length === 0
        ? "pass"
        : statusFromRatio(entityRatio, policy.minMappingCoverage),
    detail: `${trustedEntities.length - entityMissing.length}/${trustedEntities.length} 个关键实体在故事中出场（要求 ${percent(policy.minMappingCoverage)}）${skipNote(facts.entities.length - trustedEntities.length, "实体")}`,
    ratio: entityRatio,
    missing: entityMissing,
  });

  /* 3. 实体行为：出场了还不够，做的事不能和已验证的事实相反 */
  const behaviorConflictsFound: ConsistencyIssue[] = [];
  const behaviorNotShown: string[] = [];
  const conflictingEntities = new Set<string>();
  let behaviorChecked = 0;
  let behaviorOk = 0;

  for (const entity of trustedEntities) {
    // 行为核对用严格称呼（不含「馆方」「该馆」这类指代），避免把别的实体的动作算过来
    const variants = nameVariants(entity, false);
    const mapping = structure.character_mapping.find((item) => {
      const real = normalizeForMatch(item.real_entity);
      return real.length > 0 && variants.some((name) => real.includes(name) || name.includes(real));
    });
    const roleNorm = mapping ? normalizeForMatch(mapping.fable_role) : "";
    const contexts = [...variants, roleNorm]
      .filter(Boolean)
      .flatMap((needle) => contextsAround(storyIndex, needle));
    if (contexts.length === 0) continue; // 没出场的问题交给「实体出场」

    behaviorChecked += 1;
    const factText = `${entity.role} ${entity.evidence}`.trim();
    const factWords = [...new Set(polarityIn(factText).map((item) => item.word))];
    const roleText = normalizeForMatch(entity.role);

    let shown = false;
    const conflicts: { detail: string; story: string }[] = [];
    for (const context of contexts) {
      const contextNorm = normalizeForMatch(context.text);
      if (factWords.some((word) => contextNorm.includes(normalizeForMatch(word)))) shown = true;
      if (roleText && coverageRatio(contextNorm, roleText) >= 0.5) shown = true;

      for (const detail of behaviorConflicts(factText, context.text)) {
        if (conflicts.some((item) => item.detail === detail)) continue; // 同一处矛盾只报一次
        conflicts.push({ detail, story: `第 ${context.paragraph} 段「${quote(context.text)}」` });
      }
    }

    if (conflicts.length > 0) {
      // 中等保真也「不能换事实」（见 fidelity 约束），只有高度童话化才降级成警告
      const severity: CheckStatus = policy.band === "playful" ? "warn" : "fail";
      conflictingEntities.add(entity.name);
      for (const conflict of conflicts.slice(0, 2)) {
        const issue: ConsistencyIssue = {
          check: "behavior",
          kind: "contradiction",
          severity,
          fact: `实体「${entity.name}」${entity.role ? `：原文说它${entity.role}` : ""}（证据：${quote(entity.evidence, 28)}）`,
          story: conflict.story,
          hint: `这里和原文相反：${conflict.detail}。请改成原文里的做法，或干脆不写这个动作。`,
        };
        issues.push(issue);
        behaviorConflictsFound.push(issue);
      }
      continue;
    }

    // 只有事实里能提取出「方向明确的动作」时，才敢判断「行为没体现」；
    // 否则像「馆长，说明经费来源」这种描述性 role 会大面积误报。
    if (factWords.length > 0 && !shown) {
      behaviorNotShown.push(entity.name);
      issues.push({
        check: "behavior",
        kind: "weak",
        severity: "warn",
        fact: `实体「${entity.name}」的行为没被体现（原文：${quote(entity.role || entity.evidence, 28)}）`,
        story: contexts[0] ? `第 ${contexts[0].paragraph} 段「${quote(contexts[0].text)}」` : "",
        hint: "它出场了，但没做原文里那件事。请补一个具体动作，别只提名字。",
      });
      continue;
    }

    behaviorOk += 1;
  }

  const behaviorRatio = behaviorChecked === 0 ? 1 : behaviorOk / behaviorChecked;
  const behaviorStatus: CheckStatus =
    behaviorChecked === 0
      ? "pass"
      : behaviorConflictsFound.length > 0
        ? policy.band === "playful"
          ? "warn"
          : "fail"
        : behaviorNotShown.length * 2 > behaviorChecked
          ? "warn"
          : "pass";
  checks.push({
    id: "behavior",
    label: "实体行为",
    status: behaviorStatus,
    detail:
      behaviorChecked === 0
        ? "关键实体都没有出场，行为无从核对"
        : `${behaviorChecked} 个出场实体中，${conflictingEntities.size} 个行为与原文矛盾、${behaviorNotShown.length} 个行为没体现${policy.band === "playful" ? "（高度童话化：矛盾只记警告）" : "（矛盾直接判不通过）"}`,
    ratio: Math.max(0, Math.min(1, behaviorRatio)),
    missing: [
      ...behaviorConflictsFound.map((issue) => issue.fact),
      ...behaviorNotShown.map((name) => `${name}（行为没体现）`),
    ],
  });

  /* 4. 时间线事件：覆盖率 + 数字/实体锚点；时间点单独核查 */
  const threshold = eventThreshold(policy);
  const trustedTimeline = facts.timeline.filter((item) => item.verified);
  const uncovered: string[] = [];
  const timeMissing: string[] = [];
  for (const item of trustedTimeline) {
    const eventNorm = normalizeForMatch(item.event);
    const ratio = coverageRatio(storyNorm, eventNorm);

    // 纯字符串比对会误杀「换了说法的同一事件」。只要事件里的数字或实体名在故事里出现，
    // 就把门槛放宽到 45%，避免把正常改写判成漏写。
    // 数字锚点同时认阿拉伯数字和中文数字（「两小时」↔「2 小时」），
    // 否则「延长开放两小时」写成「久了两个小时」会被误判成漏写。
    const anchors = [
      ...(item.event.match(/\d+(?:\.\d+)?%?/g) ?? []),
      ...chineseNumeralAnchors(item.event),
      ...facts.entities
        .filter((entity) => item.event.includes(entity.name))
        .map((entity) => entity.name),
    ];
    const anchored = anchors.some((token) => storyNorm.includes(normalizeForMatch(token)));
    const covered = ratio >= threshold || (anchored && ratio >= threshold * 0.45);

    if (!covered) {
      uncovered.push(`${item.event}（当前覆盖 ${percent(ratio)}，要求 ${percent(threshold)}）`);
      const near = closestSentence(sentences, eventNorm);
      issues.push({
        check: "events",
        kind: "missing",
        severity: "fail",
        fact: `事件「${item.event}」${item.time ? `（时间：${item.time}）` : ""}`,
        story: near.text ? `最接近的是第 ${near.paragraph} 段「${quote(near.text)}」（覆盖 ${percent(near.ratio)}）` : "",
        hint: "把这件事写进冲突或结局段落，保留原来的先后顺序。",
      });
    }

    const time = item.time.trim();
    if (time && !storyNorm.includes(normalizeForMatch(time))) {
      timeMissing.push(`${time}（事件：${item.event.slice(0, 20)}）`);
    }
  }
  const eventRatio =
    trustedTimeline.length === 0 ? 1 : 1 - uncovered.length / trustedTimeline.length;
  const timeNote = timeMissing.length > 0 ? `；${timeMissing.length} 个时间点没写进故事` : "";
  checks.push({
    id: "events",
    label: "事件覆盖",
    status:
      trustedTimeline.length === 0 ? "pass" : statusFromRatio(eventRatio, policy.minEventCoverage),
    detail:
      trustedTimeline.length === 0
        ? facts.timeline.length > 0
          ? "时间线均未通过定位，本次不作为硬性要求"
          : "原文没有明确时间线"
        : `${trustedTimeline.length - uncovered.length}/${trustedTimeline.length} 个事件被写进故事（要求 ${percent(policy.minEventCoverage)}）${timeNote}${skipNote(facts.timeline.length - trustedTimeline.length, "事件")}`,
    ratio: eventRatio,
    missing: uncovered,
  });

  /* 5. 因果：四态判定 —— 只有「因、果、连接」三者都在才算保留 */
  const trustedCausal = facts.causal_links.filter((item) => item.verified);
  const brokenCausal: string[] = [];
  const unlinkedCausal: string[] = [];
  let causalCredit = 0;
  for (const link of trustedCausal) {
    const causeNorm = normalizeForMatch(link.cause);
    const effectNorm = normalizeForMatch(link.effect);
    const causeRatio = coverageRatio(storyNorm, causeNorm);
    const effectRatio = coverageRatio(storyNorm, effectNorm);
    const bothPresent = causeRatio >= 0.28 && effectRatio >= 0.24;
    const oneSide = Math.max(causeRatio, effectRatio) >= 0.3;

    // 同一段里同时出现因与果，或某段含连接词且至少有一侧
    const together = paragraphNorms.some(
      (paragraph) =>
        coverageRatio(paragraph, causeNorm) >= 0.5 && coverageRatio(paragraph, effectNorm) >= 0.5,
    );
    const connectorNear = paragraphNorms.some(
      (paragraph) =>
        CAUSAL_CONNECTORS.some((word) => paragraph.includes(word)) &&
        (coverageRatio(paragraph, causeNorm) >= 0.35 || coverageRatio(paragraph, effectNorm) >= 0.35),
    );
    const linked = bothPresent && (together || connectorNear);

    let credit = 0;
    if (linked) credit = 1;
    else if (bothPresent) credit = 0.5;
    else if (oneSide) credit = 0.25;
    causalCredit += credit;

    const pair = `${link.cause} → ${link.effect}`;
    if (credit < 1) {
      const near = closestSentence(
        sentences,
        causeRatio >= effectRatio ? causeNorm : effectNorm,
      );
      const storyPart = near.text
        ? `第 ${near.paragraph} 段「${quote(near.text)}」（因 ${percent(causeRatio)} / 果 ${percent(effectRatio)}）`
        : "故事里找不到对应的句子";

      if (bothPresent) {
        unlinkedCausal.push(`${pair}（因与果都提到了，但没写出因果关系）`);
        issues.push({
          check: "causal",
          kind: "unlinked",
          severity: strict ? "fail" : "warn",
          fact: `因果链「${link.cause}」导致「${link.effect}」`,
          story: storyPart,
          hint: `两件事都写了，但读不出谁导致谁。用「于是」「结果」「因为…所以」把「${link.cause}」和「${link.effect}」连在同一段里。`,
        });
      } else if (oneSide) {
        brokenCausal.push(`${pair}（只剩一侧痕迹）`);
        issues.push({
          check: "causal",
          kind: "missing",
          severity: "fail",
          fact: `因果链「${link.cause}」导致「${link.effect}」`,
          story: storyPart,
          hint: `因果链断了一半：${causeRatio >= effectRatio ? "写了原因，没写结果" : "写了结果，没写原因"}。请把缺的那一半补进同一段。`,
        });
      } else {
        brokenCausal.push(`${pair}（因果完全消失）`);
        issues.push({
          check: "causal",
          kind: "missing",
          severity: "fail",
          fact: `因果链「${link.cause}」导致「${link.effect}」`,
          story: storyPart,
          hint: "这条因果在故事里完全消失了。请让前一件事成为后一件事的原因，不要只保留结果。",
        });
      }
    }
  }
  const causalRatio = trustedCausal.length === 0 ? 1 : causalCredit / trustedCausal.length;
  const causalThreshold = strict ? 0.85 : policy.band === "medium" ? 0.6 : 0.4;
  checks.push({
    id: "causal",
    label: "因果保留",
    status:
      trustedCausal.length === 0 ? "pass" : statusFromRatio(causalRatio, causalThreshold),
    detail:
      trustedCausal.length === 0
        ? facts.causal_links.length > 0
          ? "因果链均未通过定位，本次不作为硬性要求"
          : "原文没有明确因果"
        : `${Math.round(causalCredit * 10) / 10}/${trustedCausal.length} 条因果链成立（因+果+连接都齐才算满分；要求 ${percent(causalThreshold)}）${skipNote(facts.causal_links.length - trustedCausal.length, "因果")}`,
    ratio: causalRatio,
    missing: [...brokenCausal, ...unlinkedCausal],
  });

  /* 6. 争议：多方立场不能被单边化，高保真更严格 */
  const trustedDisputes = facts.disputes.filter((item) => item.verified);
  const silentDisputes: string[] = [];
  const oneSided: string[] = [];
  let disputeCredit = 0;
  for (const dispute of trustedDisputes) {
    const topicRatio = coverageRatio(storyNorm, normalizeForMatch(dispute.topic));
    const positionRatios = dispute.positions.map((text) => ({
      text,
      ratio: coverageRatio(storyNorm, normalizeForMatch(text)),
    }));
    const coveredPositions = positionRatios.filter((item) => item.ratio >= 0.2);

    if (coveredPositions.length === 0 && topicRatio < 0.25) {
      silentDisputes.push(dispute.topic);
      const near = closestSentence(sentences, normalizeForMatch(dispute.topic));
      issues.push({
        check: "disputes",
        kind: "missing",
        severity: "fail",
        fact: `争议「${dispute.topic}」（各方：${dispute.positions.join(" / ") || "仅一方"}）`,
        story: near.text ? `最接近的是第 ${near.paragraph} 段「${quote(near.text)}」` : "",
        hint: "这个故事里的分歧被抹掉了，请把争议本身写出来。",
      });
      continue;
    }
    if (dispute.positions.length >= 2 && coveredPositions.length === 1) {
      const missingSide = positionRatios.find((item) => item.ratio < 0.2);
      oneSided.push(
        `${dispute.topic}（只写了「${coveredPositions[0].text.slice(0, 20)}」，缺「${missingSide?.text.slice(0, 20) ?? "另一方"}」）`,
      );
      disputeCredit += 0.4;
      const near = closestSentence(sentences, normalizeForMatch(coveredPositions[0].text));
      issues.push({
        check: "disputes",
        kind: "one_sided",
        severity: strict ? "fail" : "warn",
        fact: `争议「${dispute.topic}」只呈现了一方：${coveredPositions[0].text}`,
        story: near.text ? `第 ${near.paragraph} 段「${quote(near.text)}」` : "",
        hint: `另一方被忽略了：请补上「${missingSide?.text.slice(0, 30) ?? "原文里的另一方说法"}」，两边都要出场。`,
      });
      continue;
    }
    disputeCredit += 1;
  }
  const disputeRatio = trustedDisputes.length === 0 ? 1 : disputeCredit / trustedDisputes.length;
  const disputeThreshold = strict ? 0.9 : policy.band === "medium" ? 0.7 : 0.5;
  checks.push({
    id: "disputes",
    label: "争议呈现",
    status:
      trustedDisputes.length === 0 ? "pass" : statusFromRatio(disputeRatio, disputeThreshold),
    detail:
      trustedDisputes.length === 0
        ? facts.disputes.length > 0
          ? "争议点均未通过定位，本次不作为硬性要求"
          : "原文未呈现争议"
        : `${trustedDisputes.length - silentDisputes.length}/${trustedDisputes.length} 个争议点出现，其中 ${oneSided.length} 个被单边化（要求 ${percent(disputeThreshold)}）${skipNote(facts.disputes.length - trustedDisputes.length, "争议")}`,
    ratio: disputeRatio,
    missing: [...silentDisputes, ...oneSided],
  });

  /* 7. 角色映射依据：映射理由必须能挂到已验证事实上，而不是凭功能类比硬凑 */
  const mappingConflicts: ConsistencyIssue[] = [];
  const mappingUnsupported: string[] = [];
  let mappingChecked = 0;
  let mappingOk = 0;

  for (const mapping of structure.character_mapping) {
    const realNorm = normalizeForMatch(mapping.real_entity);
    if (!realNorm) continue;
    const entity = trustedEntities.find((candidate) =>
      nameVariants(candidate, false).some(
        (form) => realNorm.includes(form) || form.includes(realNorm),
      ),
    );
    if (!entity) continue; // 映射到了未通过定位的实体，没有事实可核对

    mappingChecked += 1;
    const forms = nameVariants(entity, false);
    const factText = `${entity.role} ${entity.evidence}`.trim();
    const factNorm = normalizeForMatch(factText);
    const mappingText = `${mapping.description} ${mapping.interest} ${mapping.power_position}`.trim();
    const mappingNorm = normalizeForMatch(mappingText);

    // ① 理由与事实相反（原文「拒绝」，理由写成「同意」）
    const conflicts = behaviorConflicts(factText, mappingText);

    // ② 理由有没有引用事实：名字/称谓、动作词、数字，或与该实体相关的因果 / 争议
    const anchors = [
      ...forms,
      ...polarityIn(factText).map((item) => item.word),
      ...(factText.match(/\d+(?:\.\d+)?/g) ?? []),
    ];
    const anchoredByText =
      anchors.some((anchor) => anchor && mappingNorm.includes(normalizeForMatch(anchor))) ||
      coverageRatio(factNorm, normalizeForMatch(mapping.description)) >= 0.3;

    const relatedCausal = trustedCausal.filter((link) =>
      forms.some(
        (form) =>
          normalizeForMatch(link.cause).includes(form) ||
          normalizeForMatch(link.effect).includes(form),
      ),
    );
    const anchoredByCausal = relatedCausal.some(
      (link) =>
        coverageRatio(mappingNorm, normalizeForMatch(link.cause)) >= 0.5 ||
        coverageRatio(mappingNorm, normalizeForMatch(link.effect)) >= 0.5,
    );

    const relatedDisputes = trustedDisputes.filter((dispute) =>
      forms.some((form) => normalizeForMatch(dispute.topic).includes(form)),
    );
    const anchoredByDispute = relatedDisputes.some(
      (dispute) =>
        coverageRatio(mappingNorm, normalizeForMatch(dispute.topic)) >= 0.5 ||
        dispute.positions.some(
          (position) => coverageRatio(mappingNorm, normalizeForMatch(position)) >= 0.5,
        ),
    );

    if (conflicts.length > 0) {
      const issue: ConsistencyIssue = {
        check: "mapping",
        kind: "contradiction",
        severity: policy.band === "high" ? "fail" : "warn",
        fact: `映射「${mapping.real_entity} → ${mapping.fable_role}」的理由与原文相反（原文：${quote(entity.role || entity.evidence, 28)}）`,
        story: `理由写的是「${quote(mapping.description, 30)}」`,
        hint: `映射理由要基于事实：${conflicts[0]}。请改成原文里的行为/立场/因果，或换一个依据。`,
      };
      issues.push(issue);
      mappingConflicts.push(issue);
      continue;
    }

    if (anchoredByText || anchoredByCausal || anchoredByDispute) {
      mappingOk += 1;
      continue;
    }

    mappingUnsupported.push(`${mapping.real_entity}（理由没引用已验证事实）`);
    issues.push({
      check: "mapping",
      kind: "weak",
      severity: "warn",
      fact: `映射「${mapping.real_entity} → ${mapping.fable_role}」的理由没有引用事实（原文：${quote(entity.role || entity.evidence, 28)}）`,
      story: `理由写的是「${quote(mapping.description, 30)}」`,
      hint: "理由里要带上它在事实中的具体行为、立场或因果，不要只写「因为它是主角」这类功能类比。",
    });
  }

  const mappingRatio = mappingChecked === 0 ? 1 : mappingOk / mappingChecked;
  const mappingThreshold =
    policy.band === "high" ? 0.85 : policy.band === "medium" ? 0.65 : 0.4;
  const mappingStatus: CheckStatus =
    mappingChecked === 0
      ? "pass"
      : mappingConflicts.length > 0 && policy.band === "high"
        ? "fail"
        : statusFromRatio(mappingRatio, mappingThreshold);
  checks.push({
    id: "mapping",
    label: "映射依据",
    status: mappingStatus,
    detail:
      mappingChecked === 0
        ? "没有可核对的角色映射（实体均未通过原文定位）"
        : `${mappingOk}/${mappingChecked} 条映射理由能对上已验证事实${mappingConflicts.length > 0 ? `，其中 ${mappingConflicts.length} 条与事实相反` : ""}${mappingUnsupported.length > 0 ? `，${mappingUnsupported.length} 条没引用事实` : ""}（要求 ${percent(mappingThreshold)}）`,
    ratio: mappingRatio,
    missing: [...mappingConflicts.map((issue) => issue.fact), ...mappingUnsupported],
  });

  /* 8. 文风：新闻腔是「新闻摘要套壳」的典型特征 */
  const toneHits: { label: string; text: string }[] = [];
  for (const phrase of BANNED_PHRASES) {
    if (fullStory.includes(phrase)) toneHits.push({ label: "新闻用语", text: phrase });
  }
  for (const { label, pattern } of NEWS_PATTERNS) {
    const matched = fullStory.match(pattern);
    if (matched) toneHits.push({ label, text: matched[0] });
  }
  const opening = paragraphs[0]?.slice(0, 24) ?? "";
  const openingIsDuplicate = toneHits.some((hit) => opening.includes(hit.text));
  if (!openingIsDuplicate && /^(近日|日前|据报道|据新华社|本报讯|截至)/.test(opening)) {
    toneHits.push({ label: "新闻式开头", text: opening });
  }
  const hits = toneHits.map((hit) =>
    hit.label === "新闻用语" ? hit.text : `${hit.label}「${hit.text.slice(0, 12)}」`,
  );
  const allowedHits = mode === "humor_daily" ? 2 : 1;
  checks.push({
    id: "tone",
    label: "去新闻腔",
    status: hits.length === 0 ? "pass" : hits.length <= allowedHits ? "warn" : "fail",
    detail:
      hits.length === 0
        ? "没有检测到新闻腔用语"
        : `出现 ${hits.length} 处新闻腔${mode === "humor_daily" ? "（幽默日报可少量戏仿，上限 2 处）" : ""}`,
    ratio: hits.length === 0 ? 1 : hits.length <= allowedHits ? 0.55 : 0,
    missing: hits,
  });

  /* 9. 结构：full_story 必须是独立成篇，而不是三段拼接 */
  const partsLength =
    structure.beginning.length + structure.conflict.length + structure.resolution.length;
  const lengthRatio = partsLength === 0 ? 1 : fullStory.length / partsLength;
  const stitched =
    partsLength > 0 &&
    lengthRatio < 1.08 &&
    [structure.beginning, structure.conflict, structure.resolution].every((part) =>
      fullStory.includes(part.trim().slice(0, Math.min(24, part.trim().length))),
    );
  const tooFewParagraphs = paragraphs.length > 0 && paragraphs.length < 3;
  const structureStatus: CheckStatus = stitched
    ? "warn"
    : tooFewParagraphs || lengthRatio < 0.55
      ? "fail"
      : "pass";
  checks.push({
    id: "structure",
    label: "成篇连贯",
    status: structureStatus,
    detail: stitched
      ? "full_story 与结构段落几乎等长且逐段包含，疑似直接拼接"
      : tooFewParagraphs
        ? `只有 ${paragraphs.length} 段，读起来像摘要而不是故事（建议 5–8 段）`
        : `full_story 长度为结构段落的 ${Math.round(lengthRatio * 100)}%`,
    ratio: structureStatus === "pass" ? 1 : structureStatus === "warn" ? 0.55 : 0,
    missing: [],
  });

  /* 9b. 复读：同一句原样重复 = 模型陷入死循环。
   * 这种文本长度和段落数都正常（甚至比要求还长），长度类检查完全看不出来，
   * 必须按句子去重比例单独判，而且属于一票否决 —— 复读的文本没有任何信息量。 */
  const repetition = repetitionStats(fullStory);
  const looping = repetition.maxRepeat >= 3 || repetition.repeatedRatio > 0.4;
  const uniqueSentences = Math.round((1 - repetition.repeatedRatio) * repetition.sentenceCount);
  checks.push({
    id: "repetition",
    label: "无复读",
    status: looping ? "fail" : "pass",
    detail: looping
      ? `同一句话最多重复 ${repetition.maxRepeat} 次，${repetition.sentenceCount} 句里只有 ${uniqueSentences} 句是新的：「${quote(
          repetition.sample,
          24,
        )}」`
      : `句子重复率 ${Math.round(repetition.repeatedRatio * 100)}%，没有成段复读`,
    ratio: looping ? 0 : 1,
    missing: [],
  });
  if (looping) {
    issues.push({
      check: "repetition",
      kind: "repetition",
      severity: "fail",
      fact: `「${quote(repetition.sample, 20)}」这句话重复了 ${repetition.maxRepeat} 次`,
      story: `全文 ${repetition.sentenceCount} 句，只有 ${uniqueSentences} 句是新的`,
      hint: "重写全文：每一句都要往前推进情节，已经写过的句子不能再出现。",
    });
  }

  /**
   * 10. 原文短语复用（span 先行的生成侧验收）。
   *
   * 高保真（fidelity ≥ 80）时，故事不能只是「意思对」，还要把原文的关键表述留下：
   * 这些短语都是 pickKeyPhrases 从已验证 evidence 里截出来的连续子串，
   * 所以要求「逐字出现」是合理的；容忍度按 fidelity 走。
   */
  const keyPhrases = policy.fidelity >= 80 ? pickKeyPhrases(facts, 10) : [];
  if (keyPhrases.length > 0) {
    const tolerance = toleranceForFidelity(policy.fidelity);
    const phraseMissing: string[] = [];
    for (const phrase of keyPhrases) {
      const usage = phraseUsage(fullStory, phrase, tolerance);
      if (!usage.used) {
        phraseMissing.push(`${phrase}（最接近处 ${percent(usage.similarity)}）`);
        const near = closestSentence(sentences, normalizeForMatch(phrase));
        issues.push({
          check: "phrases",
          kind: "missing",
          severity: "warn",
          fact: `原文关键短语「${phrase}」`,
          story: near.text ? `第 ${near.paragraph} 段「${quote(near.text)}」` : "",
          hint: "这是原文里的原话，请原样嵌进正文（可以加前后文，但不能换说法）。",
        });
      }
    }
    const phraseRatio = 1 - phraseMissing.length / keyPhrases.length;
    const phraseThreshold = strict ? 0.9 : 0.75;
    checks.push({
      id: "phrases",
      label: "原文短语复用",
      status: statusFromRatio(phraseRatio, phraseThreshold),
      detail: `${keyPhrases.length - phraseMissing.length}/${keyPhrases.length} 条原文关键短语被保留（保真度 ${policy.fidelity} 要求 ≥ ${percent(phraseThreshold)}，且必须是原话而不是同义改写）`,
      ratio: phraseRatio,
      missing: phraseMissing,
    });
  }

  /**
   * 11. 事实可信度：如果抽取到的事实全部没通过原文定位，后面的检查其实没有依据，
   * 必须显式说出来，否则「全部跳过」会算出一个虚高的分数。
   */
  const totalFactItems =
    facts.entities.length +
    facts.timeline.length +
    facts.numbers.length +
    facts.causal_links.length +
    facts.disputes.length;
  const trustedFactItems =
    trustedEntities.length +
    trustedTimeline.length +
    trustedNumbers.length +
    trustedCausal.length +
    trustedDisputes.length;
  if (totalFactItems > 0 && trustedFactItems === 0) {
    checks.push({
      id: "grounding",
      label: "事实可信度",
      status: "warn",
      detail:
        "抽取到的事实全部未通过原文定位，本次只能检查文风与结构，事实层面的结论不可信；建议重新抽取或换一段正文。",
      ratio: 0,
      missing: [],
    });
  } else if (totalFactItems === 0) {
    // 抽取降级（一条事实都没抽出来）时，其余检查全是「0/0 通过」，
    // 加权平均会算出接近满分 —— 这是最危险的情况：垃圾内容配上 100 分。
    // 这里显式判 fail，并把话说白：不是「都对」，而是「没得核对」。
    checks.push({
      id: "grounding",
      label: "事实可信度",
      status: "fail",
      detail:
        "本次没有抽出任何可核对的事实（抽取降级），故事内容无法与原文对照，高分不代表正确，请人工核对原文。",
      ratio: 0,
      missing: [],
    });
  }

  const totalWeight = checks.reduce((sum, item) => sum + (WEIGHTS[item.id] ?? 1), 0);
  const earned = checks.reduce(
    (sum, item) => sum + (WEIGHTS[item.id] ?? 1) * ratioScore(item.status),
    0,
  );
  const score = Math.round((earned / totalWeight) * 100);

  /* 事实骨架 fail 不能被文风/结构分救回来 —— 高保真下直接判不通过 */
  const hardFailed = checks.filter(
    (check) => HARD_CHECKS.has(check.id) && check.status === "fail",
  );
  const anyFailed = checks.some((check) => check.status === "fail");
  let level: CheckStatus =
    score >= policy.minCheckScore ? "pass" : score >= policy.minCheckScore - 15 ? "warn" : "fail";
  if (anyFailed && level === "pass") level = "warn";
  if (hardFailed.length > 0 && policy.band === "high") level = "fail";

  return {
    score,
    level,
    checks,
    missing_numbers: numberMissing,
    missing_entities: entityMissing,
    uncovered_events: uncovered,
    banned_phrases: hits,
    // 严重度高的排前面：重写时先修矛盾，再补覆盖
    issues: issues.sort((a, b) => severityRank(b.severity) - severityRank(a.severity)),
    judge: { used: false, verdict: "skipped", score: 0, issues: [] },
  };
}

function severityRank(severity: CheckStatus): number {
  if (severity === "fail") return 2;
  if (severity === "warn") return 1;
  return 0;
}

/* ------------------------------------------------------------------ *
 * 重写反馈
 * ------------------------------------------------------------------ */

/**
 * 把核查结果翻译成「可以直接喂给模型的具体修改指令」。
 *
 * 优先消费 report.issues：每条都带「哪条事实 / 故事哪句 / 怎么改」，
 * 模型看到的就不再是「覆盖不足」这种笼统结论，而是「第 3 段把馆方的拒绝写成了同意」。
 */
export function collectRepairIssues(input: {
  report: FactCheckReport;
  facts: ExtractedFacts;
  policy: FidelityPolicy;
}): string[] {
  const { report, policy } = input;
  const lines: string[] = [];
  const seen = new Set<string>();

  const push = (line: string) => {
    if (seen.has(line)) return;
    seen.add(line);
    lines.push(line);
  };

  const byCheck = (id: string) => report.issues.filter((issue) => issue.check === id);

  /* 因果优先：这是最容易「看起来对、其实断了」的一项 */
  for (const issue of byCheck("causal").slice(0, 4)) {
    push(`【因果】${issue.fact}。故事里对应的是 ${issue.story || "（找不到对应段落）"}。${issue.hint}`);
  }

  /* 实体行为矛盾：比缺事实更严重，排在覆盖问题之前 */
  for (const issue of byCheck("behavior").slice(0, 4)) {
    const tag = issue.kind === "contradiction" ? "行为矛盾" : "行为缺失";
    push(`【${tag}】${issue.fact}。故事里对应的是 ${issue.story || "（找不到对应段落）"}。${issue.hint}`);
  }

  for (const issue of byCheck("disputes").slice(0, 3)) {
    const tag = issue.kind === "one_sided" ? "争议单边" : "争议缺失";
    push(`【${tag}】${issue.fact}。${issue.story ? `故事里对应的是 ${issue.story}。` : ""}${issue.hint}`);
  }

  for (const issue of byCheck("mapping").slice(0, 3)) {
    const tag = issue.kind === "contradiction" ? "映射与事实相反" : "映射缺依据";
    push(`【${tag}】${issue.fact}。${issue.story ? `${issue.story}。` : ""}${issue.hint}`);
  }

  for (const issue of byCheck("numbers").slice(0, 4)) {
    push(`【数字】${issue.fact}。${issue.hint}`);
  }

  for (const issue of byCheck("entities").slice(0, 4)) {
    push(`【实体】${issue.fact}。${issue.hint}`);
  }

  for (const issue of byCheck("events").slice(0, 4)) {
    push(`【事件】${issue.fact}。${issue.story ? `故事里对应的是 ${issue.story}。` : ""}${issue.hint}`);
  }

  for (const issue of byCheck("phrases").slice(0, 4)) {
    push(`【原话】${issue.fact}。${issue.hint}`);
  }

  const tone = report.checks.find((check) => check.id === "tone");
  if (tone && tone.status !== "pass" && tone.missing.length > 0) {
    push(
      `【文风】删掉或改写这些词——${tone.missing.slice(0, 5).join("、")}；改成场景、动作或人物对话。`,
    );
  }

  const structure = report.checks.find((check) => check.id === "structure");
  if (structure && structure.status !== "pass") {
    push(
      `【结构】${structure.detail}。请用过渡句把开端、冲突、结局连成一篇连贯故事，不要逐段照抄骨架，段落保持在 5–8 段。`,
    );
  }

  if (lines.length === 0) {
    lines.push(
      "上一版没有硬性事实错误，但整体读起来还不够像故事：请加强场景与动作，同时保持所有数字、事件与结局不变。",
    );
  }

  // 保真度越高，越要强调「只换包装」
  if (policy.fidelity >= 80) {
    lines.push(
      "本次为高保真：人名、机构名、数字、因果方向一律不得改动，原文关键短语要逐字保留，只允许改写叙述方式。",
    );
  }

  return lines.slice(0, 10);
}

export function withJudge(report: FactCheckReport, judge: JudgeResult): FactCheckReport {
  return { ...report, judge };
}
