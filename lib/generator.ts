import {
  checkConsistency,
  collectRepairIssues,
  repairNumberUnits,
  repetitionStats,
  withJudge,
} from "@/lib/consistency";
import { buildFidelityPolicy, policySnapshot, type FidelityPolicy } from "@/lib/fidelity";
import { normalizeForMatch, pickKeyPhrases, pickVerifiedFacts } from "@/lib/grounding";
import { completeJson, completeText, resolveProvider } from "@/lib/llm";
import {
  buildFactCheckJudgeSystemPrompt,
  buildFactCheckJudgeUserPrompt,
  buildFullStoryRepairPrompt,
  buildParagraphSystemPrompt,
  buildParagraphUserPrompt,
  buildFullStorySystemPrompt,
  buildFullStoryUserPrompt,
  buildStoryStructureSystemPrompt,
  buildStoryStructureUserPrompt,
} from "@/lib/prompts";
import {
  FableOutputSchema,
  FACT_CHECK_JUDGE_JSON_SCHEMA,
  JudgeOutputSchema,
  STORY_STRUCTURE_JSON_SCHEMA,
  StoryStructureSchema,
  type ExtractedFacts,
  type FableOutput,
  type FactCheckReport,
  type GenerateRequest,
  type JudgeOutput,
  type StoryStructure,
} from "@/lib/types";
import { suggestAge } from "@/lib/utils";

/**
 * 难点 3：映射合理性校验。
 * 「关键实体没被映射」不是文风问题，而是结构缺陷，所以让它触发 completeJson 的
 * 带问题重试，而不是等用户肉眼发现。
 */
function validateStructure(
  structure: StoryStructure,
  facts: ExtractedFacts,
  policy: FidelityPolicy,
  /**
   * 放宽模式（本地小模型）：长度与映射覆盖这类检查，3B 基本做不到，
   * 重试一次只是白等 1 分钟。放过它们，改用告警 + consistency 的「映射依据」检查兜底。
   */
  relaxed = false,
): string[] {
  const issues: string[] = [];

  if (relaxed) return issues;

  if (structure.beginning.trim().length < 20 || structure.conflict.trim().length < 30) {
    issues.push("beginning / conflict 过短：请把处境和核心矛盾写清楚，而不是一句话带过。");
  }

  if (facts.entities.length > 0 && structure.character_mapping.length === 0) {
    issues.push("character_mapping 为空：必须为关键实体建立角色映射，并写清映射依据与理由。");
    return issues;
  }

  // 地点类实体通常直接保留原名（"城市图书馆"就是场景），不强制映射成角色
  const mappable = facts.entities.filter((entity) => entity.type !== "place");
  const requiredEntities = mappable.length > 0 ? mappable : facts.entities;

  const missing: string[] = [];
  for (const entity of requiredEntities) {
    const name = normalizeForMatch(entity.name);
    const matched = structure.character_mapping.some((mapping) => {
      const real = normalizeForMatch(mapping.real_entity);
      return real.length > 0 && (real.includes(name) || name.includes(real));
    });
    if (!matched) missing.push(entity.name);
  }

  const required = Math.ceil(requiredEntities.length * policy.minMappingCoverage);
  const matchedCount = requiredEntities.length - missing.length;
  if (matchedCount < required) {
    issues.push(
      `角色映射只覆盖 ${matchedCount}/${requiredEntities.length} 个关键实体，本次保真度（${policy.fidelity}）要求至少 ${required} 个。请补充：${missing
        .slice(0, 6)
        .join("、")}`,
    );
  }

  const thin = structure.character_mapping.filter((mapping) => mapping.description.trim().length < 8);
  if (thin.length > 0) {
    issues.push(
      `以下映射缺少理由（description 必须说明该实体的权力/利益/行为如何对应到这个角色）：${thin
        .map((mapping) => mapping.real_entity)
        .slice(0, 5)
        .join("、")}`,
    );
  }

  return issues;
}

/**
 * 机械去重：小模型常在相邻段落里原样重复一整句（「港口的热闹…」出现两次）。
 * 这类重复不改语义，直接删掉后面那次即可，比让它重写可靠得多。
 * 只处理 15 字以上的句子，短句（「他说」）的重复是正常的。
 */
function dedupeSentences(text: string): { text: string; removed: string[] } {
  const paragraphs = text
    .split(/\n+/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const removed: string[] = [];
  const keptParagraphs: string[] = [];

  for (const paragraph of paragraphs) {
    const sentences = paragraph
      .split(/(?<=[。！？!?])/)
      .map((sentence) => sentence.trim())
      .filter(Boolean);
    const keptSentences: string[] = [];
    for (const sentence of sentences) {
      const key = sentence.replace(/[\s，。！？!?、；：“”‘’"'（）()「」]/g, "");
      if (key.length >= 15 && seen.has(key)) {
        removed.push(sentence);
        continue;
      }
      if (key.length >= 15) seen.add(key);
      keptSentences.push(sentence);
    }
    if (keptSentences.length > 0) keptParagraphs.push(keptSentences.join(""));
  }

  return { text: keptParagraphs.join("\n\n"), removed };
}

/**
 * 分段整理：小模型经常把整篇故事写成一段（一千多字不分段），既难读，
 * 也会让「成篇连贯」检查判不通过。这里只按句号重排段落，不改动任何文字。
 */
function paragraphize(text: string): string {
  const paragraphs = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (paragraphs.length >= 3) return paragraphs.join("\n\n");

  const sentences = paragraphs
    .join("")
    .split(/(?<=[。！？!?])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  if (sentences.length < 3) return paragraphs.join("\n\n");

  const chunks: string[] = [];
  for (let i = 0; i < sentences.length; i += 3) {
    chunks.push(sentences.slice(i, i + 3).join(""));
  }
  return chunks.join("\n\n");
}

function sanitizeStoryText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/, "").trim();
  text = text.replace(/^(好的|好，|当然|没问题)[，,。：:\s]*/, "");
  text = text.replace(/^(以下是|下面是)[^\n]{0,24}[:：]\s*/, "");
  text = text.replace(/^(故事正文|正文)[:：]\s*/, "");
  // 小模型会把提示词里的小标题原样抄进正文（如「【必须保留的原文关键短语】」），
  // 这些是给模型看的指令，不属于故事，统一剥掉。
  text = text.replace(/【[^】]{0,24}】/g, "");
  text = text.replace(/（(?:以下|正文)[^）]{0,40}(?:出现|保留|逐字)[^）]{0,20}）/g, "");
  if (
    (text.startsWith("「") && text.endsWith("」")) ||
    (text.startsWith("“") && text.endsWith("”"))
  ) {
    text = text.slice(1, -1);
  }
  text = paragraphize(text);
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function assembleStory(structure: StoryStructure): string {
  return [structure.beginning, structure.conflict, structure.resolution, structure.moral]
    .filter(Boolean)
    .join("\n\n");
}

/** 事实骨架类检查，用来判断「新版是不是真的变好了」。 */
function hardFailCount(report: FactCheckReport): number {
  return report.checks.filter(
    (check) =>
      (check.id === "numbers" || check.id === "entities" || check.id === "events") &&
      check.status === "fail",
  ).length;
}

/**
 * 是否在跑本地 GGUF。本地推理比云端慢 1-2 个数量级，
 * 所以重试策略要更保守：少重试、门槛放低，宁可给一个「够用」的结果。
 */
function isLocalInference(): boolean {
  try {
    return resolveProvider() === "local";
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 逐段生成（本地小模型）
 *
 * 一次写整篇时 3B 写到第三段就忘了前面要覆盖什么，覆盖率靠运气，还容易复读。
 * 拆成「一段一次调用」，每段只带 1–3 条必须写到的事实，覆盖率就成了结构性保证。
 * ------------------------------------------------------------------ */

type ParagraphPlan = {
  index: number;
  role: string;
  goal: string;
  facts: string[];
};

function factLine(item: { evidence: string }, label: string): string {
  const evidence = item.evidence.length > 60 ? `${item.evidence.slice(0, 60)}…` : item.evidence;
  return `${label}（原文：「${evidence}」）`;
}

/** 把已验证事实分配到 5 段：开端 / 发展 / 转折 / 结果 / 寓意。 */
function planParagraphs(facts: ExtractedFacts, structure: StoryStructure): ParagraphPlan[] {
  const entities = facts.entities
    .filter((item) => item.verified)
    .map((item) => factLine(item, `人物/机构「${item.name}」`));
  const events = facts.timeline
    .filter((item) => item.verified)
    .map((item) => factLine(item, `事件「${item.time} ${item.event}」`));
  const numbers = facts.numbers
    .filter((item) => item.verified)
    .map((item) => factLine(item, `数字 ${item.value}${item.unit}`));
  const disputes = facts.disputes
    .filter((item) => item.verified)
    .map((item) => factLine(item, `争议「${item.topic}」，立场：${item.positions.join(" / ")}`));

  const buckets: string[][] = [[], [], [], []];
  // 人物先出场，事件和数字顺着叙事推进铺开，争议放在转折段
  entities.slice(0, 2).forEach((item) => buckets[0].push(item));
  entities.slice(2, 4).forEach((item) => buckets[1].push(item));
  if (events[0]) buckets[1].push(events[0]);
  if (numbers[0]) buckets[1].push(numbers[0]);
  disputes.slice(0, 1).forEach((item) => buckets[2].push(item));
  events.slice(1, 2).forEach((item) => buckets[2].push(item));
  numbers.slice(1, 2).forEach((item) => buckets[2].push(item));
  events.slice(2).forEach((item) => buckets[3].push(item));
  numbers.slice(2).forEach((item) => buckets[3].push(item));
  entities.slice(4).forEach((item) => buckets[3].push(item));

  return [
    { index: 1, role: "开端", goal: structure.beginning, facts: buckets[0] },
    { index: 2, role: "发展", goal: structure.conflict, facts: buckets[1] },
    { index: 3, role: "转折", goal: "把矛盾推到最紧张的地方，让不同立场的人都说话", facts: buckets[2] },
    { index: 4, role: "结果", goal: structure.resolution, facts: buckets[3] },
    { index: 5, role: "寓意", goal: `点出寓意（意思接近：${structure.moral}），不要照抄这句话`, facts: [] },
  ];
}

async function writeStoryByParagraph(input: {
  structure: StoryStructure;
  facts: ExtractedFacts;
  policy: FidelityPolicy;
  mode: GenerateRequest["mode"];
  ageHint?: GenerateRequest["age_hint"];
  title?: string;
}): Promise<{
  text: string;
  attempts: number;
  degraded: boolean;
  warnings: string[];
  durationMs: number;
}> {
  const started = Date.now();
  const plan = planParagraphs(input.facts, input.structure);
  const paragraphs: string[] = [];
  const warnings: string[] = [];
  let attempts = 0;

  for (const step of plan) {
    const previousTail = paragraphs.length
      ? paragraphs[paragraphs.length - 1].slice(-70)
      : undefined;
    try {
      const result = await completeText({
        systemPrompt: buildParagraphSystemPrompt({
          policy: input.policy,
          mode: input.mode,
          ageHint: input.ageHint,
          role: step.role,
          index: step.index,
          total: plan.length,
        }),
        userPrompt: buildParagraphUserPrompt({
          title: input.title,
          role: step.role,
          index: step.index,
          total: plan.length,
          goal: step.goal,
          facts: step.facts,
          previousTail,
          nextHint: plan[step.index]?.role,
        }),
        temperature: Math.min(0.9, input.policy.temperature + 0.06),
        minChars: 80,
        maxTokens: 420,
        maxAttempts: 1,
        label: `第 ${step.index} 段`,
      });
      attempts += result.attempts;
      const text = sanitizeStoryText(result.text);
      if (text.length >= 60) {
        paragraphs.push(text);
      } else {
        warnings.push(`第 ${step.index} 段（${step.role}）太短，已跳过。`);
      }
    } catch (error) {
      warnings.push(
        `第 ${step.index} 段（${step.role}）生成失败，已跳过：${
          error instanceof Error ? error.message.slice(0, 60) : "未知错误"
        }`,
      );
    }
  }

  return {
    text: paragraphs.join("\n\n"),
    attempts,
    degraded: paragraphs.length < 3,
    warnings,
    durationMs: Date.now() - started,
  };
}

/**
 * 难点 4：full_story 是独立第二次生成，不是把三段拼起来。
 * 失败（为空/过短）时回退到结构拼接，并在结果里标记 degraded。
 */
async function writeFullStory(input: {
  structure: StoryStructure;
  facts: ExtractedFacts;
  policy: FidelityPolicy;
  mode: GenerateRequest["mode"];
  ageHint?: GenerateRequest["age_hint"];
  /** 高保真时要求逐字复用的原文关键短语 */
  keyPhrases?: string[];
}): Promise<{
  text: string;
  attempts: number;
  degraded: boolean;
  warnings: string[];
  durationMs: number;
}> {
  const started = Date.now();
  const local = isLocalInference();
  /**
   * 长度门槛：云端按策略要求（340/420/380 字）。
   * 本地小模型容易只写一段就收尾，但 400 字以下读起来不像故事，
   * 所以门槛定在 400 并允许重试一次 —— 一次重写约 45 秒，换来的是完整的起承转合。
   */
  const minChars = local
    ? 400
    : input.policy.band === "high"
      ? 340
      : input.policy.band === "medium"
        ? 420
        : 380;

  try {
    const result = await completeText({
      systemPrompt: buildFullStorySystemPrompt({
        policy: input.policy,
        mode: input.mode,
        ageHint: input.ageHint,
      }),
      userPrompt: buildFullStoryUserPrompt({
        structure: input.structure,
        facts: input.facts,
        policy: input.policy,
        mode: input.mode,
        keyPhrases: input.keyPhrases,
      }),
      temperature: Math.min(0.95, input.policy.temperature + 0.08),
      minChars,
      // 500–800 字的故事 ≈ 700–1000 token，给 1100 足够；再多就是模型在复读
      maxTokens: 1100,
      label: "完整故事",
    });
    return {
      text: sanitizeStoryText(result.text),
      attempts: result.attempts,
      degraded: false,
      warnings: [],
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      text: assembleStory(input.structure),
      attempts: 1,
      degraded: true,
      warnings: [
        `完整故事生成失败，已回退为结构拼接（质量会下降）：${
          error instanceof Error ? error.message : "未知错误"
        }`,
      ],
      durationMs: Date.now() - started,
    };
  }
}

/**
 * 第二阶段总流程：
 *   骨架（结构化 JSON）→ 完整故事（纯文本）→ 一致性核查 → 不通过则带问题重写
 *
 * 重试上限与降级（优化点）
 *   - 故事最多产出 2 版：初稿 1 版 + 重写 1 版，绝不无限重试；
 *   - 骨架生成失败不再抛错，而是用事实拼一个最小骨架继续，保证请求不整体失败；
 *   - 最终仍未通过时，把「未完全通过」写进 generation.warnings，返回当前最好的版本。
 */
const MAX_STORY_ROUNDS = 2;

/** 骨架彻底失败时的兜底：用已验证事实拼一个能写下去的最小骨架。 */
function fallbackStructure(facts: ExtractedFacts, title?: string): StoryStructure {
  const headline = facts.headline.trim() || title?.trim() || "未命名故事";
  const core = facts.core_event.trim() || headline;
  const lastEvent = facts.timeline[facts.timeline.length - 1]?.event.trim();
  const dispute = facts.disputes[0];
  return {
    title: headline,
    beginning: core,
    conflict: dispute ? `围绕「${dispute.topic}」，各方说法并不一致。` : lastEvent || core,
    resolution: lastEvent || core,
    moral: "先把事实看清楚，再决定怎么说。",
    character_mapping: [],
    age_suggestion: "",
  };
}

export async function generateFable(request: GenerateRequest): Promise<FableOutput> {
  const started = Date.now();
  const policy = buildFidelityPolicy(request.fidelity);
  const facts = request.extracted_facts;
  const warnings: string[] = [];
  const title = request.title?.trim() || request.article?.title;

  // 只把通过原文逐字定位的事实交给模型：定位失败的条目连"可信输入"都算不上，
  // 让它参与生成只会把幻觉放大。extracted_facts 原样返回，界面仍能标黄核对。
  const trusted = pickVerifiedFacts(facts);
  const usableFacts = trusted.facts;
  warnings.push(...trusted.notes);
  if (trusted.notes.length > 0) {
    // 降级标记：让「部分事实未通过验证」在 generation.warnings 里一眼可见
    warnings.push("【部分事实未通过验证】已把定位失败的事实排除在生成输入之外，最终输出里仍会标黄供人工核对。");
  }

  // 骨架生成失败不抛错：降级成最小骨架继续走后面的流程，保证整个请求不失败
  let structure: StoryStructure;
  let structureMeta = { provider: "", model: "", attempts: 0, repaired: false };
  let structureDegraded = false;
  const structureStarted = Date.now();
  const localModel = isLocalInference();
  try {
    const structureResult = await completeJson<StoryStructure>({
      schemaName: "StoryStructure",
      schema: StoryStructureSchema,
      jsonSchema: STORY_STRUCTURE_JSON_SCHEMA,
      systemPrompt: buildStoryStructureSystemPrompt({
        policy,
        mode: request.mode,
        ageHint: request.age_hint,
      }),
      userPrompt: buildStoryStructureUserPrompt({
        title,
        facts: usableFacts,
        policy,
        mode: request.mode,
      }),
      temperature: policy.temperature,
      // 骨架是短 JSON：给 900 token 足够，避免小模型一路写到上限、一次调用耗几分钟
      maxTokens: 900,
      validate: (candidate) => {
        const issues = validateStructure(candidate, usableFacts, policy, localModel);
        if (issues.length > 0) console.log(`[news2fable] 骨架校验未过：${issues.join(" / ")}`);
        return issues;
      },
    });
    structure = structureResult.data;
    structureMeta = {
      provider: structureResult.provider,
      model: structureResult.model,
      attempts: structureResult.attempts,
      repaired: structureResult.repaired,
    };
  } catch (error) {
    structureDegraded = true;
    structure = fallbackStructure(usableFacts, title);
    warnings.push(
      `【骨架降级】故事骨架生成失败，已用事实拼出最小骨架继续：${
        error instanceof Error ? error.message : "未知错误"
      }`,
    );
  }
  // 本地推理很慢，把每阶段耗时打到终端，方便判断时间花在哪一步
  console.log(
    `[news2fable] 骨架 ${((Date.now() - structureStarted) / 1000).toFixed(1)}s（${structureMeta.attempts} 次${structureDegraded ? "，已降级" : ""}）`,
  );

  // span 先行在生成侧的落点：高保真不再允许自由改写，必须复用原文关键短语。
  // 这些短语来自已验证 evidence 的连续子串，写进提示词就是「可执行的约束」而不是「请注意忠实」。
  const keyPhrases = policy.fidelity >= 80 ? pickKeyPhrases(usableFacts, 10) : [];

  if (structure.character_mapping.length === 0 && usableFacts.entities.length > 0) {
    warnings.push("模型没有给出角色映射，故事会直接用真实名称叙述（小模型常见，可在界面「角色映射」处看到空缺）。");
  }

  /**
   * 本地小模型走逐段生成：每段只带 1–3 条必须写到的事实，覆盖率是结构性的，
   * 也不容易出现「写到第三段就跑飞」。云端模型能力足够，仍然一次成篇。
   */
  const story = localModel
    ? await writeStoryByParagraph({
        structure,
        facts: usableFacts,
        policy,
        mode: request.mode,
        ageHint: request.age_hint,
        title: title || usableFacts.headline,
      })
    : await writeFullStory({
        structure,
        facts: usableFacts,
        policy,
        mode: request.mode,
        ageHint: request.age_hint,
        keyPhrases,
      });
  warnings.push(...story.warnings);
  console.log(
    `[news2fable] 故事 ${story.durationMs ? `${(story.durationMs / 1000).toFixed(1)}s` : ""}${story.text.length} 字（${story.attempts} 次${story.degraded ? "，已降级" : ""}${localModel ? "，逐段" : ""}）`,
  );

  /**
   * 复读护栏：3B 会陷入「同一句话原样重复几十遍」的死循环，输出很长但信息量为零。
   * 这种文本在长度/段落数上反而「达标」，不做前置拦截就会一路走到核查里。
   * 一旦检出就直接换成结构拼接（短但干净），并在告警里说明。
   */
  let storyText = story.text;
  let storyDegraded = story.degraded;
  const loop = repetitionStats(storyText);
  if (loop.maxRepeat >= 3 || loop.repeatedRatio > 0.4) {
    warnings.push(
      `【复读降级】生成结果里「${loop.sample.slice(0, 24)}」重复了 ${loop.maxRepeat} 次（全文 ${
        loop.sentenceCount
      } 句只有 ${Math.round((1 - loop.repeatedRatio) * loop.sentenceCount)} 句是新的），已放弃该版本，改用结构段落拼接。`,
    );
    storyText = assembleStory(structure);
    storyDegraded = true;
    console.log(
      `[news2fable] 检出复读：maxRepeat=${loop.maxRepeat} ratio=${loop.repeatedRatio.toFixed(2)}，已回退为结构拼接`,
    );
  }

  /**
   * 数字机械兜底（B）：故事里写了「8 万万元」这类单位错误时，直接换成原文的写法。
   * 只做「同一数字、单位不同、且原文只有一种写法」的无歧义替换，不生成任何新内容，
   * 所以不会引入新事实，但能把量级错误这一类问题清零。
   */
  const articleText = request.article
    ? `${request.article.title}\n${request.article.content}`
    : undefined;
  const numberFix = repairNumberUnits(storyText, articleText ?? `${facts.core_event}\n${facts.numbers.map((item) => item.evidence).join("\n")}`);
  if (numberFix.changes.length > 0) {
    storyText = numberFix.text;
    warnings.push(
      `已机械修正 ${numberFix.changes.length} 处数字单位：${numberFix.changes
        .map((item) => `${item.from} → ${item.to}`)
        .join("、")}`,
    );
    console.log(
      `[news2fable] 数字兜底修正 ${numberFix.changes.length} 处：${numberFix.changes
        .map((item) => `${item.from}→${item.to}`)
        .join("、")}`,
    );
  }

  // 机械去重：删掉相邻段落里原样重复的长句（不改语义，比重新生成可靠）
  const dedupe = dedupeSentences(storyText);
  if (dedupe.removed.length > 0) {
    storyText = dedupe.text;
    warnings.push(
      `已删除 ${dedupe.removed.length} 处重复句：${dedupe.removed
        .slice(0, 2)
        .map((item) => `「${item.slice(0, 20)}…」`)
        .join("、")}`,
    );
    console.log(`[news2fable] 去重删除 ${dedupe.removed.length} 句`);
  }

  let fullStory = storyText;
  let report = checkConsistency({
    facts,
    structure,
    fullStory,
    policy,
    mode: request.mode,
    articleText,
  });
  let storyAttempts = story.attempts;
  let regenerated = false;

  /**
   * 重写循环：最多 MAX_STORY_ROUNDS 版（初稿已占 1 版）。
   * 触发条件：总分不通过、任一项检查 fail（否则会被加权平均稀释）、或高保真下的 warn。
   * 本地 GGUF 只在一票否决（level=fail）时重写 —— 一次重写在 CPU 上要 2-3 分钟，
   * 为了修一个 warn 把用户晾在那里并不划算。
   * 只在「确实变好」时替换；改坏了就保留原版并停止 —— 不为修一个问题引入更多问题。
   */
  const localInference = isLocalInference();
  for (let round = 2; round <= MAX_STORY_ROUNDS; round += 1) {
    const hasFailedCheck = report.checks.some((check) => check.status === "fail");
    const needsRepair =
      !storyDegraded &&
      (localInference
        ? report.level === "fail"
        : report.level === "fail" ||
          hasFailedCheck ||
          (policy.band === "high" && report.level === "warn"));
    if (!needsRepair) break;

    try {
      const repaired = await completeText({
        systemPrompt: buildFullStorySystemPrompt({
          policy,
          mode: request.mode,
          ageHint: request.age_hint,
        }),
        userPrompt: buildFullStoryRepairPrompt({
          story: fullStory,
          feedback: collectRepairIssues({ report, facts, policy }),
          policy,
          mode: request.mode,
        }),
        temperature: Math.max(0.2, policy.temperature - 0.05),
        minChars: 280,
        maxTokens: 1100,
        maxAttempts: 1,
        label: "完整故事",
      });
      storyAttempts += repaired.attempts;

      const candidate = sanitizeStoryText(repaired.text);
      if (candidate.length < 260) {
        warnings.push(`第 ${round} 版重写过短（${candidate.length} 字），已放弃，保留当前版本。`);
        break;
      }

      const candidateReport = checkConsistency({
        facts,
        structure,
        fullStory: candidate,
        policy,
        mode: request.mode,
        articleText,
      });
      // 只在真的变好时替换：先比总分，再比事实骨架的失败项数量，避免「分数一样但事实更差」
      const improved =
        candidateReport.score > report.score ||
        (candidateReport.score === report.score &&
          hardFailCount(candidateReport) < hardFailCount(report));
      if (!improved) {
        warnings.push(
          `第 ${round} 版重写没有更好（${candidateReport.score} 分，原 ${report.score} 分），保留原版本并停止重试。`,
        );
        break;
      }

      fullStory = candidate;
      report = candidateReport;
      regenerated = true;
    } catch (error) {
      warnings.push(
        `一致性重写失败，保留当前版本：${error instanceof Error ? error.message : "未知错误"}`,
      );
      break;
    }
  }

  /**
   * 降级标记：用完重试次数仍未通过时明确写进 warnings。
   * 这里不抛错 —— 用户拿到一个「可读但需要人工核对」的结果，比整个请求 500 有用。
   */
  if (report.level !== "pass") {
    const failed = report.checks
      .filter((check) => check.status === "fail")
      .map((check) => check.label);
    warnings.push(
      `【一致性检查未完全通过】得分 ${report.score}（通过线 ${policy.minCheckScore}）${
        failed.length > 0 ? `，未通过项：${failed.join("、")}` : ""
      }。已停止自动重试，返回当前最好的版本，请核对标黄事实。`,
    );
  }

  // 可选的语义核查（默认关闭，避免每次生成多一次调用）
  if (request.fact_check === "llm") {
    try {
      const judge = await completeJson<JudgeOutput>({
        schemaName: "FactCheckJudge",
        schema: JudgeOutputSchema,
        jsonSchema: FACT_CHECK_JUDGE_JSON_SCHEMA,
        systemPrompt: buildFactCheckJudgeSystemPrompt(),
        userPrompt: buildFactCheckJudgeUserPrompt({ facts, story: fullStory, policy }),
        temperature: 0,
        maxAttempts: 1,
      });
      report = withJudge(report, {
        used: true,
        verdict: judge.data.verdict,
        score: judge.data.score,
        issues: judge.data.issues,
      });
    } catch (error) {
      report = withJudge(report, {
        used: false,
        verdict: "skipped",
        score: 0,
        issues: [`核查模型调用失败：${error instanceof Error ? error.message : "未知错误"}`],
      });
    }
  }

  return FableOutputSchema.parse({
    ...structure,
    full_story: fullStory,
    age_suggestion: structure.age_suggestion || suggestAge(request.mode, request.fidelity),
    fidelity_used: policy.fidelity,
    fidelity_policy: policySnapshot(policy),
    extracted_facts: facts,
    mode: request.mode,
    fact_check: report,
    generation: {
      provider: structureMeta.provider,
      model: structureMeta.model,
      structure_attempts: structureMeta.attempts,
      story_attempts: storyAttempts,
      repaired: structureMeta.repaired,
      regenerated,
      // 骨架降级或故事降级都算 degraded，界面会提示质量下降
      degraded: storyDegraded || structureDegraded,
      duration_ms: Date.now() - started,
      warnings,
    },
  });
}
