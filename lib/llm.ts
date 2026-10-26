import { existsSync } from "node:fs";
import type { ZodType, ZodTypeDef } from "zod";
import { appConfig, describeProvider, type LlmProviderId } from "@/lib/config";
import { buildFidelityPolicy } from "@/lib/fidelity";
import { formatZodIssues, parseJsonFromText } from "@/lib/json";
import { buildJsonRepairPrompt, buildTextRetryPrompt } from "@/lib/prompts";
import { getProvider, getProviderStatusList, LlmError, resolveProviderId } from "@/lib/provider";

export { LlmError };

/**
 * 只约束输出类型 T：schema 允许带 `.default()`（输入侧可选、输出侧必填），
 * 否则 `ZodType<T>` 会把 Input 默认成 Output，导致带 default 的 schema 无法传入。
 */
export type OutputSchema<T> = ZodType<T, ZodTypeDef, unknown>;

/** 模型输出既不是合法 JSON、也不满足 Zod / 业务约束时抛出。 */
export class StructuredOutputError extends Error {
  readonly code = "MODEL_OUTPUT_INVALID";
  readonly issues: string[];
  readonly raw: string;
  readonly schemaName: string;

  constructor(input: { schemaName: string; issues: string[]; raw: string }) {
    super(`模型输出无法通过 ${input.schemaName} 校验`);
    this.name = "StructuredOutputError";
    this.schemaName = input.schemaName;
    this.issues = input.issues;
    this.raw = input.raw;
  }
}

export type StructuredResult<T> = {
  data: T;
  attempts: number;
  repaired: boolean;
  provider: string;
  model: string;
  durationMs: number;
  raw: string;
};

export function resolveProvider(): LlmProviderId {
  return resolveProviderId();
}

export function getLlmPublicStatus() {
  const configured = appConfig.provider;
  let active: LlmProviderId | "unconfigured" = "unconfigured";
  try {
    active = resolveProviderId();
  } catch {
    active = "unconfigured";
  }

  return {
    configured,
    active,
    label: active === "unconfigured" ? "未配置模型" : describeProvider(active),
    providers: getProviderStatusList(),
    local: {
      path: appConfig.llama.modelPath,
      exists: existsSync(appConfig.llama.modelPath),
    },
    openai: {
      ready: Boolean(appConfig.openai.apiKey),
      model: appConfig.openai.model,
      baseUrl: appConfig.openai.baseUrl,
    },
    llamaServer: {
      ready: Boolean(appConfig.llamaServer.baseUrl),
      baseUrl: appConfig.llamaServer.baseUrl,
      model: appConfig.llamaServer.model,
    },
    limits: {
      timeoutMs: appConfig.llm.timeoutMs,
      maxAttempts: appConfig.llm.maxAttempts,
    },
  };
}

function truncateForPrompt(text: string, max = 3000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断）`;
}

/**
 * 难点 5：严格的结构化调用。
 *
 * 1) 第一次调用直接拿 JSON；
 * 2) 解析 / Zod / 业务校验任一失败，把「具体问题」回灌给模型再试一次（温度降低）；
 * 3) 仍然失败就抛出 StructuredOutputError，把问题清单和原始输出带到 API，前端能看到原因。
 *
 * validate 钩子让上层能加业务约束（例如「必须至少有一个实体」「映射必须覆盖实体」），
 * 这些约束同样会触发重试，而不是静默接受残缺结果。
 */
export async function completeJson<T>(input: {
  schemaName: string;
  schema: OutputSchema<T>;
  jsonSchema: object;
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  maxAttempts?: number;
  /** 单次生成的 token 上限；结构化输出一般不需要太长，本地模型可借此收尾 */
  maxTokens?: number;
  validate?: (data: T) => string[];
}): Promise<StructuredResult<T>> {
  const provider = getProvider();
  const jsonSchema = input.jsonSchema as Record<string, unknown>;
  const maxAttempts = input.maxAttempts ?? appConfig.llm.maxAttempts;
  const issues: string[] = [];
  let lastRaw = "";
  const started = Date.now();

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const userPrompt =
      attempt === 1
        ? input.userPrompt
        : buildJsonRepairPrompt({
            schemaName: input.schemaName,
            raw: truncateForPrompt(lastRaw),
            issues: issues.join("\n\n"),
          });

    const result = await provider.complete({
      systemPrompt: input.systemPrompt,
      userPrompt,
      temperature: attempt === 1 ? input.temperature : Math.min(input.temperature, 0.15),
      jsonSchema,
      jsonMode: true,
      maxTokens: input.maxTokens,
    });
    lastRaw = result.text;

    const parsed = tryParse(input.schema, result.text);
    if (!parsed.ok) {
      issues.push(`第 ${attempt} 次输出解析失败：\n${parsed.issues}`);
      continue;
    }

    const semanticIssues = input.validate?.(parsed.data) ?? [];
    if (semanticIssues.length > 0) {
      issues.push(`第 ${attempt} 次输出不满足业务约束：\n${semanticIssues.join("\n")}`);
      continue;
    }

    return {
      data: parsed.data,
      attempts: attempt,
      repaired: attempt > 1,
      provider: result.provider,
      model: result.model,
      durationMs: Date.now() - started,
      raw: result.text,
    };
  }

  throw new StructuredOutputError({
    schemaName: input.schemaName,
    issues,
    raw: lastRaw,
  });
}

/**
 * 纯文本补全（用于写 full_story）。
 * 故事不适合塞进 JSON 转义，所以走纯文本 + 长度/空值重试；
 * 结构化字段（title/beginning/...）仍然走 completeJson。
 */
export async function completeText(input: {
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  maxTokens?: number;
  minChars?: number;
  maxAttempts?: number;
  label?: string;
}): Promise<{ text: string; attempts: number; provider: string; model: string }> {
  const provider = getProvider();
  const minChars = input.minChars ?? 200;
  const maxAttempts = input.maxAttempts ?? appConfig.llm.maxAttempts;
  let previous = "";
  let issues = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const userPrompt =
      attempt === 1
        ? input.userPrompt
        : buildTextRetryPrompt({
            label: input.label ?? "文本",
            previous: truncateForPrompt(previous, 1200),
            issues,
          });

    const result = await provider.complete({
      systemPrompt: input.systemPrompt,
      userPrompt,
      temperature: attempt === 1 ? input.temperature : Math.max(0.2, input.temperature - 0.2),
      maxTokens: input.maxTokens,
      jsonMode: false,
    });

    const text = result.text.trim();
    previous = text;
    if (text.length >= minChars) {
      return { text, attempts: attempt, provider: result.provider, model: result.model };
    }
    issues =
      text.length === 0
        ? "上一次输出为空。"
        : `上一次输出只有 ${text.length} 字，少于要求的 ${minChars} 字，内容被截断或过于简略。`;
  }

  throw new StructuredOutputError({
    schemaName: input.label ?? "Text",
    issues: [issues || "输出为空"],
    raw: previous,
  });
}

function tryParse<T>(
  schema: OutputSchema<T>,
  raw: string,
): { ok: true; data: T } | { ok: false; issues: string } {
  try {
    const json = parseJsonFromText(raw);
    const result = schema.safeParse(json);
    if (result.success) return { ok: true, data: result.data };
    return { ok: false, issues: formatZodIssues(result.error) };
  } catch (error) {
    return {
      ok: false,
      issues: error instanceof Error ? error.message : "JSON 解析失败",
    };
  }
}

/** 兼容旧调用点：温度现在由 fidelity 策略统一决定。 */
export function temperatureForFidelity(fidelity: number): number {
  return buildFidelityPolicy(fidelity).temperature;
}
