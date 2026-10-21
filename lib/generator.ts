import { completeJson, temperatureForFidelity } from "@/lib/llm";
import { buildStorySystemPrompt, buildStoryUserPrompt } from "@/lib/prompts";
import {
  FableOutputSchema,
  GENERATED_STORY_JSON_SCHEMA,
  GeneratedStorySchema,
  type FableOutput,
  type GenerateRequest,
  type GeneratedStory,
} from "@/lib/types";
import { suggestAge } from "@/lib/utils";

/** 第二阶段：只根据抽取结果 + 保真度 + 模式写故事。 */
export async function generateFable(request: GenerateRequest): Promise<FableOutput> {
  const story = await completeJson<GeneratedStory>({
    schemaName: "GeneratedStory",
    schema: GeneratedStorySchema,
    jsonSchema: GENERATED_STORY_JSON_SCHEMA,
    systemPrompt: buildStorySystemPrompt({
      fidelity: request.fidelity,
      mode: request.mode,
      ageHint: request.age_hint,
    }),
    userPrompt: buildStoryUserPrompt({
      title: request.title ?? request.article?.title,
      extractedFacts: request.extracted_facts,
      fidelity: request.fidelity,
      mode: request.mode,
    }),
    temperature: temperatureForFidelity(request.fidelity),
  });

  const fullStory = story.full_story.trim() || assembleStory(story);
  return FableOutputSchema.parse({
    ...story,
    full_story: fullStory,
    age_suggestion: story.age_suggestion || suggestAge(request.mode, request.fidelity),
    fidelity_used: request.fidelity,
    extracted_facts: request.extracted_facts,
    mode: request.mode,
  });
}

function assembleStory(story: Pick<GeneratedStory, "beginning" | "conflict" | "resolution" | "moral">): string {
  return [story.beginning, story.conflict, story.resolution, story.moral].filter(Boolean).join("\n\n");
}

