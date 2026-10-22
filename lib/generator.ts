import { checkConsistency, withJudge } from "@/lib/consistency";
import { buildFidelityPolicy, policySnapshot, type FidelityPolicy } from "@/lib/fidelity";
import { normalizeForMatch } from "@/lib/grounding";
import { completeJson, completeText } from "@/lib/llm";
import {
  buildFactCheckJudgeSystemPrompt,
  buildFactCheckJudgeUserPrompt,
  buildFullStoryRepairPrompt,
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
): string[] {
  const issues: string[] = [];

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

function sanitizeStoryText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/, "").trim();
  text = text.replace(/^(好的|好，|当然|没问题)[，,。：:\s]*/, "");
  text = text.replace(/^(以下是|下面是)[^\n]{0,24}[:：]\s*/, "");
  text = text.replace(/^(故事正文|正文)[:：]\s*/, "");
  if (
    (text.startsWith("「") && text.endsWith("」")) ||
    (text.startsWith("“") && text.endsWith("”"))
  ) {
    text = text.slice(1, -1);
  }
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function assembleStory(structure: StoryStructure): string {
  return [structure.beginning, structure.conflict, structure.resolution, structure.moral]
    .filter(Boolean)
    .join("\n\n");
}

function issueList(report: FactCheckReport): string[] {
  return report.checks
    .filter((check) => check.status !== "pass")
    .map((check) => {
      const missing = check.missing.length ? `：${check.missing.slice(0, 5).join("、")}` : "";
      return `${check.label}——${check.detail}${missing}`;
    });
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
}): Promise<{ text: string; attempts: number; degraded: boolean; warnings: string[] }> {
  const minChars =
    input.policy.band === "high" ? 340 : input.policy.band === "medium" ? 420 : 380;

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
      }),
      temperature: Math.min(0.95, input.policy.temperature + 0.08),
      minChars,
      label: "完整故事",
    });
    return { text: sanitizeStoryText(result.text), attempts: result.attempts, degraded: false, warnings: [] };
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
    };
  }
}

/**
 * 第二阶段总流程：
 *   骨架（结构化 JSON）→ 完整故事（纯文本）→ 一致性核查 → 不通过则带问题重写一次
 */
export async function generateFable(request: GenerateRequest): Promise<FableOutput> {
  const started = Date.now();
  const policy = buildFidelityPolicy(request.fidelity);
  const facts = request.extracted_facts;
  const warnings: string[] = [];
  const title = request.title?.trim() || request.article?.title;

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
      facts,
      policy,
      mode: request.mode,
    }),
    temperature: policy.temperature,
    validate: (structure) => validateStructure(structure, facts, policy),
  });

  const structure = structureResult.data;

  const story = await writeFullStory({
    structure,
    facts,
    policy,
    mode: request.mode,
    ageHint: request.age_hint,
  });
  warnings.push(...story.warnings);

  let fullStory = story.text;
  let report = checkConsistency({ facts, structure, fullStory, policy, mode: request.mode });
  let storyAttempts = story.attempts;
  let regenerated = false;

  // 核查不通过 → 带着具体问题重写一次，而不是直接把低分结果交给用户
  if (report.level === "fail" && !story.degraded) {
    try {
      const repaired = await completeText({
        systemPrompt: buildFullStorySystemPrompt({
          policy,
          mode: request.mode,
          ageHint: request.age_hint,
        }),
        userPrompt: buildFullStoryRepairPrompt({
          story: fullStory,
          issues: issueList(report),
          policy,
        }),
        temperature: Math.max(0.2, policy.temperature - 0.05),
        minChars: 280,
        maxAttempts: 1,
        label: "完整故事",
      });
      const candidate = sanitizeStoryText(repaired.text);
      if (candidate.length >= 260) {
        const candidateReport = checkConsistency({
          facts,
          structure,
          fullStory: candidate,
          policy,
          mode: request.mode,
        });
        // 只在真的变好时替换，避免越改越差
        if (candidateReport.score >= report.score) {
          fullStory = candidate;
          report = candidateReport;
          regenerated = true;
          storyAttempts += repaired.attempts;
        }
      }
    } catch (error) {
      warnings.push(
        `一致性重写失败，保留当前版本：${error instanceof Error ? error.message : "未知错误"}`,
      );
    }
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
      provider: structureResult.provider,
      model: structureResult.model,
      structure_attempts: structureResult.attempts,
      story_attempts: storyAttempts,
      repaired: structureResult.repaired,
      regenerated,
      degraded: story.degraded,
      duration_ms: Date.now() - started,
      warnings,
    },
  });
}
