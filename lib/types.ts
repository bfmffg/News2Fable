import { z } from "zod";

/* ------------------------------------------------------------------ *
 * 基础枚举
 * ------------------------------------------------------------------ */

export const GenerationModeSchema = z.enum(["fairy_tale", "fable", "humor_daily"]);
export type GenerationMode = z.infer<typeof GenerationModeSchema>;

export const AgeHintSchema = z.enum(["auto", "6-8", "9-12", "13+", "all"]);
export type AgeHint = z.infer<typeof AgeHintSchema>;

/** 实体类型：决定它能被映射成什么样的故事角色，而不是随便起个动物名。 */
export const EntityTypeSchema = z.enum(["person", "organization", "place", "group", "other"]);
export type EntityType = z.infer<typeof EntityTypeSchema>;

/** 映射依据：权力 / 利益 / 行为 / 功能。要求模型显式说明，而不是随意分配。 */
export const RelationBasisSchema = z.enum(["power", "interest", "behavior", "function"]);
export type RelationBasis = z.infer<typeof RelationBasisSchema>;

export const FidelityBandSchema = z.enum(["high", "medium", "playful"]);
export type FidelityBand = z.infer<typeof FidelityBandSchema>;

/** 数字处理策略：逐字保留 / 改写但可回指 / 意象化。 */
export const NumberPolicySchema = z.enum(["verbatim", "explained", "symbolic"]);
export type NumberPolicy = z.infer<typeof NumberPolicySchema>;

/** 命名策略：保留真名 / 允许映射 / 自由命名。 */
export const NamingPolicySchema = z.enum(["verbatim", "mapped", "free"]);
export type NamingPolicy = z.infer<typeof NamingPolicySchema>;

export const CheckStatusSchema = z.enum(["pass", "warn", "fail"]);
export type CheckStatus = z.infer<typeof CheckStatusSchema>;

/* ------------------------------------------------------------------ *
 * 第一阶段：事实抽取（带原文证据）
 * ------------------------------------------------------------------ */

/**
 * 难点 1「事实抽取的准确性与稳定性」的核心结构。
 * 每条事实都必须带 evidence（原文逐字片段），服务端会回到正文里做定位校验，
 * 定位不到的条目会被标记为 unverified，数字类事实会被直接剔除，避免幻觉流入第二阶段。
 */
export const FactEntitySchema = z.object({
  id: z.string().default(""),
  name: z.string().min(1),
  type: EntityTypeSchema.default("other"),
  /** 在事件中做了什么（原文支持，不得推断动机） */
  role: z.string().default(""),
  /** 原文逐字片段 */
  evidence: z.string().default(""),
  verified: z.boolean().default(false),
});
export type FactEntity = z.infer<typeof FactEntitySchema>;

export const FactTimelineItemSchema = z.object({
  id: z.string().default(""),
  time: z.string().default(""),
  event: z.string().min(1),
  evidence: z.string().default(""),
  verified: z.boolean().default(false),
});
export type FactTimelineItem = z.infer<typeof FactTimelineItemSchema>;

export const FactNumberSchema = z.object({
  id: z.string().default(""),
  value: z.string().min(1),
  unit: z.string().default(""),
  meaning: z.string().default(""),
  evidence: z.string().default(""),
  verified: z.boolean().default(false),
});
export type FactNumber = z.infer<typeof FactNumberSchema>;

export const CausalLinkSchema = z.object({
  id: z.string().default(""),
  cause: z.string().min(1),
  effect: z.string().min(1),
  evidence: z.string().default(""),
  verified: z.boolean().default(false),
});
export type CausalLink = z.infer<typeof CausalLinkSchema>;

export const DisputeSchema = z.object({
  id: z.string().default(""),
  topic: z.string().min(1),
  /** 各方说法，按原文顺序；只有一方发声时也照实记录 */
  positions: z.array(z.string()).default([]),
  evidence: z.string().default(""),
  verified: z.boolean().default(false),
});
export type Dispute = z.infer<typeof DisputeSchema>;

/** 证据定位结果：服务端计算，不来自模型。 */
export const GroundingReportSchema = z.object({
  total: z.number().min(0).default(0),
  verified: z.number().min(0).default(0),
  /** 0-1，verified / total */
  coverage: z.number().min(0).max(1).default(0),
  unverified: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});
export type GroundingReport = z.infer<typeof GroundingReportSchema>;

export const ExtractedFactsSchema = z.object({
  headline: z.string().default(""),
  /** 核心事件：2-3 句客观陈述 */
  core_event: z.string().default(""),
  entities: z.array(FactEntitySchema).default([]),
  timeline: z.array(FactTimelineItemSchema).default([]),
  numbers: z.array(FactNumberSchema).default([]),
  causal_links: z.array(CausalLinkSchema).default([]),
  disputes: z.array(DisputeSchema).default([]),
  uncertain: z.array(z.string()).default([]),
  grounding: GroundingReportSchema.default({
    total: 0,
    verified: 0,
    coverage: 0,
    unverified: [],
    warnings: [],
  }),
});
export type ExtractedFacts = z.infer<typeof ExtractedFactsSchema>;

/**
 * 模型实际输出的抽取草稿（服务端再补 id / verified / grounding）。
 *
 * span 是「span 先行」模式的锚点：模型先选定原文里的某个编号片段（S12），
 * 再从该片段里逐字复制 evidence。它只是定位提示，服务端仍以 evidence 的
 * 逐字对齐结果为准；span 填错或留空不会让事实通过，只会让重抽提示更精确。
 */
const DraftSpanSchema = z.string().default("");

export const FactDraftSchema = z.object({
  headline: z.string().min(1),
  core_event: z.string().min(1),
  entities: z
    .array(
      z.object({
        name: z.string().min(1),
        type: EntityTypeSchema,
        role: z.string(),
        evidence: z.string(),
        span: DraftSpanSchema,
      }),
    )
    .min(1),
  timeline: z.array(
    z.object({
      time: z.string(),
      event: z.string().min(1),
      evidence: z.string(),
      span: DraftSpanSchema,
    }),
  ),
  numbers: z.array(
    z.object({
      value: z.string().min(1),
      unit: z.string(),
      meaning: z.string(),
      evidence: z.string(),
      span: DraftSpanSchema,
    }),
  ),
  causal_links: z.array(
    z.object({
      cause: z.string().min(1),
      effect: z.string().min(1),
      evidence: z.string(),
      span: DraftSpanSchema,
    }),
  ),
  disputes: z.array(
    z.object({
      topic: z.string().min(1),
      positions: z.array(z.string()),
      evidence: z.string(),
      span: DraftSpanSchema,
    }),
  ),
  uncertain: z.array(z.string()),
});
export type FactDraft = z.infer<typeof FactDraftSchema>;

export const ArticleSchema = z.object({
  title: z.string(),
  content: z.string().min(1),
  byline: z.string().optional(),
  excerpt: z.string().optional(),
  sourceUrl: z.string().optional(),
});
export type Article = z.infer<typeof ArticleSchema>;

export const ExtractRequestSchema = z
  .object({
    text: z.string().optional(),
    url: z.string().optional(),
    title: z.string().optional(),
  })
  .refine((value) => Boolean(value.text?.trim() || value.url?.trim()), {
    message: "请提供新闻正文或 URL",
  });
export type ExtractRequest = z.infer<typeof ExtractRequestSchema>;

export const ExtractionMetaSchema = z.object({
  rounds: z.number().default(1),
  attempts: z.number().default(1),
  provider: z.string().default(""),
  model: z.string().default(""),
  duration_ms: z.number().default(0),
  warnings: z.array(z.string()).default([]),
});
export type ExtractionMeta = z.infer<typeof ExtractionMetaSchema>;

export const ExtractResponseSchema = z.object({
  article: ArticleSchema,
  extracted_facts: ExtractedFactsSchema,
  extraction: ExtractionMetaSchema,
});
export type ExtractResponse = z.infer<typeof ExtractResponseSchema>;

/* ------------------------------------------------------------------ *
 * 第二阶段：故事生成
 * ------------------------------------------------------------------ */

/**
 * 角色映射必须能解释「为什么这样映射」：
 * relation_basis 说明依据（权力/利益/行为/功能），description 写理由，
 * power_position / interest 记录原事件中的位置，避免随手分配角色。
 */
export const CharacterMappingSchema = z.object({
  real_entity: z.string().min(1),
  fable_role: z.string().min(1),
  relation_basis: RelationBasisSchema.default("function"),
  power_position: z.string().default(""),
  interest: z.string().default(""),
  /** 映射理由：说明该实体在事件中的权力/利益/行为如何对应到这个角色 */
  description: z.string().min(1),
});
export type CharacterMapping = z.infer<typeof CharacterMappingSchema>;

/** 结构骨架（第一次生成） */
export const StoryStructureSchema = z.object({
  title: z.string().min(1),
  beginning: z.string().min(1),
  conflict: z.string().min(1),
  resolution: z.string().min(1),
  moral: z.string().min(1),
  character_mapping: z.array(CharacterMappingSchema).default([]),
  age_suggestion: z.string().default(""),
});
export type StoryStructure = z.infer<typeof StoryStructureSchema>;

/** 完整故事（第二次生成，独立成篇，不是结构拼接） */
export const FullStoryDraftSchema = z.object({
  full_story: z.string().min(1),
});
export type FullStoryDraft = z.infer<typeof FullStoryDraftSchema>;

export const FactCheckItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: CheckStatusSchema,
  detail: z.string(),
  ratio: z.number().min(0).max(1).default(0),
  missing: z.array(z.string()).default([]),
});
export type FactCheckItem = z.infer<typeof FactCheckItemSchema>;

export const JudgeResultSchema = z.object({
  used: z.boolean().default(false),
  verdict: z.enum(["pass", "warn", "fail", "skipped"]).default("skipped"),
  score: z.number().min(0).max(100).default(0),
  issues: z.array(z.string()).default([]),
});
export type JudgeResult = z.infer<typeof JudgeResultSchema>;

/**
 * 一条可解释的核查失败记录（ConStory-Checker 式的「事实 ↔ 故事」对照）。
 *
 * fact 指明是哪一条事实没过，story 摘出故事里对应的那句话，
 * hint 是可直接执行的修改动作 —— 三者合起来才能让自动重写「改对地方」，
 * 而不是把「覆盖不足」这种笼统结论丢回给模型。
 */
export const ConsistencyIssueSchema = z.object({
  /** 哪个检查项：causal / behavior / disputes / numbers / entities / events / phrases */
  check: z.string().default(""),
  /** 失败类型：missing 缺失 / contradiction 矛盾 / unlinked 因果未连 / one_sided 单边 / weak 太弱 */
  kind: z.string().default(""),
  severity: CheckStatusSchema.default("warn"),
  /** 哪一条事实 */
  fact: z.string().default(""),
  /** 故事中的哪一部分（原句摘录，带段号） */
  story: z.string().default(""),
  /** 修改建议 */
  hint: z.string().default(""),
});
export type ConsistencyIssue = z.infer<typeof ConsistencyIssueSchema>;

export const FactCheckReportSchema = z.object({
  score: z.number().min(0).max(100),
  level: CheckStatusSchema,
  checks: z.array(FactCheckItemSchema).default([]),
  missing_numbers: z.array(z.string()).default([]),
  missing_entities: z.array(z.string()).default([]),
  uncovered_events: z.array(z.string()).default([]),
  banned_phrases: z.array(z.string()).default([]),
  /** 结构化失败清单，供自动重写逐条消费 */
  issues: z.array(ConsistencyIssueSchema).default([]),
  judge: JudgeResultSchema.default({ used: false, verdict: "skipped", score: 0, issues: [] }),
});
export type FactCheckReport = z.infer<typeof FactCheckReportSchema>;

export const FidelityPolicySnapshotSchema = z.object({
  fidelity: z.number().min(0).max(100),
  band: FidelityBandSchema,
  label: z.string(),
  summary: z.string(),
  temperature: z.number(),
  number_policy: NumberPolicySchema,
  naming_policy: NamingPolicySchema,
  min_event_coverage: z.number(),
  min_mapping_coverage: z.number(),
  min_check_score: z.number(),
});
export type FidelityPolicySnapshot = z.infer<typeof FidelityPolicySnapshotSchema>;

export const GenerationMetaSchema = z.object({
  provider: z.string().default(""),
  model: z.string().default(""),
  structure_attempts: z.number().default(1),
  story_attempts: z.number().default(1),
  repaired: z.boolean().default(false),
  regenerated: z.boolean().default(false),
  degraded: z.boolean().default(false),
  duration_ms: z.number().default(0),
  warnings: z.array(z.string()).default([]),
});
export type GenerationMeta = z.infer<typeof GenerationMetaSchema>;

export const GeneratedStorySchema = z.object({
  title: z.string().min(1),
  beginning: z.string().min(1),
  conflict: z.string().min(1),
  resolution: z.string().min(1),
  moral: z.string().min(1),
  character_mapping: z.array(CharacterMappingSchema).default([]),
  full_story: z.string().min(1),
  age_suggestion: z.string().min(1),
});
export type GeneratedStory = z.infer<typeof GeneratedStorySchema>;

export const FableOutputSchema = GeneratedStorySchema.extend({
  fidelity_used: z.number().min(0).max(100),
  fidelity_policy: FidelityPolicySnapshotSchema,
  extracted_facts: ExtractedFactsSchema,
  mode: GenerationModeSchema,
  fact_check: FactCheckReportSchema,
  generation: GenerationMetaSchema,
});
export type FableOutput = z.infer<typeof FableOutputSchema>;

export const GenerateRequestSchema = z.object({
  article: ArticleSchema.optional(),
  extracted_facts: ExtractedFactsSchema,
  title: z.string().optional(),
  fidelity: z.number().min(0).max(100),
  mode: GenerationModeSchema,
  age_hint: AgeHintSchema.optional(),
  /** off=只做确定性核查；llm=额外调用一次模型做语义核查 */
  fact_check: z.enum(["off", "llm"]).optional(),
});
export type GenerateRequest = z.infer<typeof GenerateRequestSchema>;

export const HistoryItemSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  title: z.string(),
  mode: GenerationModeSchema,
  fidelity: z.number(),
  sourcePreview: z.string(),
  result: FableOutputSchema,
});
export type HistoryItem = z.infer<typeof HistoryItemSchema>;

/* ------------------------------------------------------------------ *
 * 文案
 * ------------------------------------------------------------------ */

export const MODE_LABELS: Record<GenerationMode, string> = {
  fairy_tale: "童话模式",
  fable: "寓言模式",
  humor_daily: "幽默日报",
};

export const AGE_HINT_LABELS: Record<AgeHint, string> = {
  auto: "自动建议",
  "6-8": "6–8 岁",
  "9-12": "9–12 岁",
  "13+": "13 岁以上",
  all: "全年龄",
};

export const ENTITY_TYPE_LABELS: Record<EntityType, string> = {
  person: "人物",
  organization: "机构",
  place: "地点",
  group: "群体",
  other: "其他",
};

export const RELATION_BASIS_LABELS: Record<RelationBasis, string> = {
  power: "权力关系",
  interest: "利益关系",
  behavior: "行为关系",
  function: "功能位置",
};

export const FIDELITY_BAND_LABELS: Record<FidelityBand, string> = {
  high: "高保真",
  medium: "适度寓言化",
  playful: "高度童话化",
};

export const NUMBER_POLICY_LABELS: Record<NumberPolicy, string> = {
  verbatim: "数字逐字保留",
  explained: "数字可改写但需可回指",
  symbolic: "数字可意象化",
};

export const NAMING_POLICY_LABELS: Record<NamingPolicy, string> = {
  verbatim: "保留真实名称",
  mapped: "允许映射为角色",
  free: "可自由命名",
};

/* ------------------------------------------------------------------ *
 * node-llama-cpp 的 JSON Schema 语法只支持子集：
 * 字段全部 required，不用 anyOf / $ref，缺省用空字符串或空数组。
 * ------------------------------------------------------------------ */

export const EXTRACT_FACTS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    headline: { type: "string", maxLength: 160 },
    core_event: { type: "string", maxLength: 600 },
    entities: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string", maxLength: 60 },
          type: { type: "string", enum: ["person", "organization", "place", "group", "other"] },
          role: { type: "string", maxLength: 160 },
          evidence: { type: "string", maxLength: 200 },
          span: { type: "string", maxLength: 12 },
        },
        required: ["name", "type", "role", "evidence", "span"],
      },
    },
    timeline: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          time: { type: "string", maxLength: 60 },
          event: { type: "string", maxLength: 200 },
          evidence: { type: "string", maxLength: 200 },
          span: { type: "string", maxLength: 12 },
        },
        required: ["time", "event", "evidence", "span"],
      },
    },
    numbers: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          value: { type: "string", maxLength: 40 },
          unit: { type: "string", maxLength: 20 },
          meaning: { type: "string", maxLength: 120 },
          evidence: { type: "string", maxLength: 200 },
          span: { type: "string", maxLength: 12 },
        },
        required: ["value", "unit", "meaning", "evidence", "span"],
      },
    },
    causal_links: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          cause: { type: "string", maxLength: 160 },
          effect: { type: "string", maxLength: 160 },
          evidence: { type: "string", maxLength: 200 },
          span: { type: "string", maxLength: 12 },
        },
        required: ["cause", "effect", "evidence", "span"],
      },
    },
    disputes: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          topic: { type: "string", maxLength: 120 },
          positions: {
            type: "array",
            maxItems: 6,
            items: { type: "string", maxLength: 160 },
          },
          evidence: { type: "string", maxLength: 200 },
          span: { type: "string", maxLength: 12 },
        },
        required: ["topic", "positions", "evidence", "span"],
      },
    },
    uncertain: {
      type: "array",
      maxItems: 8,
      items: { type: "string", maxLength: 160 },
    },
  },
  required: [
    "headline",
    "core_event",
    "entities",
    "timeline",
    "numbers",
    "causal_links",
    "disputes",
    "uncertain",
  ],
} as const;

/**
 * 结构骨架的 JSON Schema。
 * 注意 maxLength：小模型会一路写到上限，字段给 1600 字时它能写出 1600 字，
 * 一次生成就要几分钟。这里按「骨架」的实际需要收紧（60–600 字），
 * 既让本地模型更快收尾，也不影响正常输出。
 */
export const STORY_STRUCTURE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string", maxLength: 60 },
    beginning: { type: "string", maxLength: 600 },
    conflict: { type: "string", maxLength: 600 },
    resolution: { type: "string", maxLength: 600 },
    moral: { type: "string", maxLength: 120 },
    character_mapping: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          real_entity: { type: "string", maxLength: 60 },
          fable_role: { type: "string", maxLength: 60 },
          relation_basis: { type: "string", enum: ["power", "interest", "behavior", "function"] },
          power_position: { type: "string", maxLength: 120 },
          interest: { type: "string", maxLength: 120 },
          description: { type: "string", maxLength: 240 },
        },
        required: [
          "real_entity",
          "fable_role",
          "relation_basis",
          "power_position",
          "interest",
          "description",
        ],
      },
    },
    age_suggestion: { type: "string", maxLength: 40 },
  },
  required: [
    "title",
    "beginning",
    "conflict",
    "resolution",
    "moral",
    "character_mapping",
    "age_suggestion",
  ],
} as const;

export const FACT_CHECK_JUDGE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: { type: "string", enum: ["pass", "warn", "fail"] },
    score: { type: "number", minimum: 0, maximum: 100 },
    issues: {
      type: "array",
      maxItems: 8,
      items: { type: "string", maxLength: 200 },
    },
  },
  required: ["verdict", "score", "issues"],
} as const;

export const JudgeOutputSchema = z.object({
  verdict: z.enum(["pass", "warn", "fail"]),
  score: z.number().min(0).max(100),
  issues: z.array(z.string()).default([]),
});
export type JudgeOutput = z.infer<typeof JudgeOutputSchema>;
