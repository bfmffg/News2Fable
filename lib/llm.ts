import { existsSync } from "node:fs";
import type { ZodType, ZodTypeDef } from "zod";
import { appConfig, describeProvider } from "@/lib/config";
import { formatZodIssues, parseJsonFromText } from "@/lib/json";
import { completeWithLlama, localModelExists } from "@/lib/llama";
import { buildJsonRepairPrompt } from "@/lib/prompts";

export type ResolvedProvider = "local" | "openai";

/**
 * 只约束输出类型 T：schema 允许带 `.default()`（输入侧字段可选、输出侧必填），
 * 否则 `ZodType<T>` 会把 Input 默认成 Output，导致带 default 的 schema 无法传入。
 */
type OutputSchema<T> = ZodType<T, ZodTypeDef, unknown>;

export function resolveProvider(): ResolvedProvider {
  const { provider } = appConfig;
  if (provider === "openai") {
    assertOpenAiConfigured();
    return "openai";
  }
  if (provider === "local") {
    return "local";
  }
  if (localModelExists()) return "local";
  if (appConfig.openai.apiKey) return "openai";
  throw new Error("auto 模式下既没有本地 GGUF，也没有配置 OPENAI_API_KEY。");
}

function assertOpenAiConfigured() {
  if (!appConfig.openai.apiKey) {
    throw new Error("已选择 OpenAI 兼容接口，但未设置 OPENAI_API_KEY。");
  }
}

export function getLlmPublicStatus() {
  const configured = appConfig.provider;
  let active: ResolvedProvider | "unconfigured" = "unconfigured";
  try {
    active = resolveProvider();
  } catch {
    active = "unconfigured";
  }

  return {
    configured,
    active,
    label: active === "unconfigured" ? "未配置模型" : describeProvider(active),
    local: {
      path: appConfig.llama.modelPath,
      exists: existsSync(appConfig.llama.modelPath),
    },
    openai: {
      ready: Boolean(appConfig.openai.apiKey),
      model: appConfig.openai.model,
      baseUrl: appConfig.openai.baseUrl,
    },
  };
}

async function completeOpenAi(input: {
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
}): Promise<string> {
  assertOpenAiConfigured();
  const response = await fetch(`${appConfig.openai.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${appConfig.openai.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: appConfig.openai.model,
      temperature: input.temperature,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: input.systemPrompt },
        { role: "user", content: input.userPrompt },
      ],
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`OpenAI 兼容接口失败（${response.status}）：${detail.slice(0, 400)}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("OpenAI 兼容接口没有返回 content");
  }
  return content;
}

async function completeRaw(input: {
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  jsonSchema?: Record<string, unknown>;
}): Promise<string> {
  const provider = resolveProvider();
  if (provider === "local") {
    return completeWithLlama(input);
  }
  return completeOpenAi(input);
}

/**
 * 统一的结构化补全：本地语法约束 + Zod 校验；失败后自动修复一次。
 */
export async function completeJson<T>(input: {
  systemPrompt: string;
  userPrompt: string;
  schema: OutputSchema<T>;
  jsonSchema: object;
  temperature: number;
  schemaName: string;
}): Promise<T> {
  const jsonSchema = input.jsonSchema as Record<string, unknown>;
  const first = await completeRaw({
    systemPrompt: input.systemPrompt,
    userPrompt: input.userPrompt,
    temperature: input.temperature,
    jsonSchema,
  });

  const parsed = tryParse(input.schema, first);
  if (parsed.ok) return parsed.data;

  const repaired = await completeRaw({
    systemPrompt: input.systemPrompt,
    userPrompt: buildJsonRepairPrompt({
      schemaName: input.schemaName,
      raw: first,
      issues: parsed.issues,
    }),
    temperature: Math.min(input.temperature, 0.2),
    jsonSchema,
  });

  const second = tryParse(input.schema, repaired);
  if (second.ok) return second.data;

  throw new Error(`模型 JSON 校验失败：\n${second.issues}`);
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

export function temperatureForFidelity(fidelity: number, base = appConfig.llama.temperature): number {
  if (fidelity >= 90) return Math.min(base, 0.25);
  if (fidelity >= 50) return Math.min(0.55, Math.max(base, 0.35));
  return Math.max(base, 0.7);
}
