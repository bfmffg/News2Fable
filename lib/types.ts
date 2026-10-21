import { z } from "zod";

export const GenerationModeSchema = z.enum(["fairy_tale", "fable", "humor_daily"]);
export type GenerationMode = z.infer<typeof GenerationModeSchema>;

export const AgeHintSchema = z.enum(["auto", "6-8", "9-12", "13+", "all"]);
export type AgeHint = z.infer<typeof AgeHintSchema>;

export const CharacterMappingSchema = z.object({
  real_entity: z.string().min(1),
  fable_role: z.string().min(1),
  description: z.string().min(1),
});
export type CharacterMapping = z.infer<typeof CharacterMappingSchema>;

/** 第一阶段：从新闻中抽出的可核验事实，禁止道德评判。 */
export const ExtractedFactsSchema = z.object({
  headline: z.string().default(""),
  who: z.array(z.string()).default([]),
  what: z.string().default(""),
  when: z.string().default(""),
  where: z.string().default(""),
  why: z.string().default(""),
  key_events: z.array(z.string()).default([]),
  numbers_and_quotes: z.array(z.string()).default([]),
  uncertain: z.array(z.string()).default([]),
});
export type ExtractedFacts = z.infer<typeof ExtractedFactsSchema>;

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

export const ExtractResponseSchema = z.object({
  article: ArticleSchema,
  extracted_facts: ExtractedFactsSchema,
});
export type ExtractResponse = z.infer<typeof ExtractResponseSchema>;

/** 模型直接生成的故事骨架（事实与保真度由服务端回填）。 */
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
  extracted_facts: ExtractedFactsSchema,
  mode: GenerationModeSchema,
});
export type FableOutput = z.infer<typeof FableOutputSchema>;

export const GenerateRequestSchema = z.object({
  article: ArticleSchema.optional(),
  extracted_facts: ExtractedFactsSchema,
  title: z.string().optional(),
  fidelity: z.number().min(0).max(100),
  mode: GenerationModeSchema,
  age_hint: AgeHintSchema.optional(),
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

/** node-llama-cpp JSON Schema 语法只支持子集，字段全部 required，缺省用空值。 */
export const EXTRACT_FACTS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    headline: { type: "string", maxLength: 160 },
    who: {
      type: "array",
      maxItems: 12,
      items: { type: "string", maxLength: 80 },
    },
    what: { type: "string", maxLength: 400 },
    when: { type: "string", maxLength: 120 },
    where: { type: "string", maxLength: 120 },
    why: { type: "string", maxLength: 240 },
    key_events: {
      type: "array",
      maxItems: 10,
      items: { type: "string", maxLength: 200 },
    },
    numbers_and_quotes: {
      type: "array",
      maxItems: 10,
      items: { type: "string", maxLength: 200 },
    },
    uncertain: {
      type: "array",
      maxItems: 8,
      items: { type: "string", maxLength: 160 },
    },
  },
  required: [
    "headline",
    "who",
    "what",
    "when",
    "where",
    "why",
    "key_events",
    "numbers_and_quotes",
    "uncertain",
  ],
} as const;

export const GENERATED_STORY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string", maxLength: 80 },
    beginning: { type: "string", maxLength: 1600 },
    conflict: { type: "string", maxLength: 1600 },
    resolution: { type: "string", maxLength: 1600 },
    moral: { type: "string", maxLength: 400 },
    character_mapping: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          real_entity: { type: "string", maxLength: 80 },
          fable_role: { type: "string", maxLength: 80 },
          description: { type: "string", maxLength: 200 },
        },
        required: ["real_entity", "fable_role", "description"],
      },
    },
    full_story: { type: "string", maxLength: 6000 },
    age_suggestion: { type: "string", maxLength: 40 },
  },
  required: [
    "title",
    "beginning",
    "conflict",
    "resolution",
    "moral",
    "character_mapping",
    "full_story",
    "age_suggestion",
  ],
} as const;
