import path from "node:path";
import { clamp } from "@/lib/utils";

/** 三种后端：进程内 GGUF、OpenAI 兼容云接口、llama.cpp server（同样走 OpenAI 兼容协议）。 */
export type LlmProviderId = "local" | "openai" | "llama_server";
export type LlmProviderConfig = LlmProviderId | "auto";

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function resolveModelPath(raw: string): string {
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(process.cwd(), raw);
}

const providerRaw = (process.env.LLM_PROVIDER ?? "local").trim();
const provider: LlmProviderConfig =
  providerRaw === "openai" || providerRaw === "auto" || providerRaw === "local" || providerRaw === "llama_server"
    ? providerRaw
    : "local";

export const appConfig = {
  provider,
  llama: {
    modelPath: resolveModelPath(
      process.env.LLAMA_MODEL_PATH ?? "./models/qwen2.5-7b-instruct-q4_k_m.gguf",
    ),
    contextSize: clamp(readNumber("LLAMA_CONTEXT_SIZE", 8192), 512, 32768),
    gpuLayers: readNumber("LLAMA_GPU_LAYERS", 0),
    maxTokens: clamp(readNumber("LLAMA_MAX_TOKENS", 2048), 128, 8192),
    // 采样温度不再单独配置：完全由 fidelity 策略决定（见 lib/fidelity.ts），
    // 避免「环境变量一个值、策略一个值」互相打架。
  },
  openai: {
    apiKey: process.env.OPENAI_API_KEY ?? "",
    baseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    model: process.env.OPENAI_MODEL ?? "gpt-4o-mini",
  },
  /** llama.cpp server：`llama-server -m model.gguf --port 8080` 后把 baseUrl 指到 http://127.0.0.1:8080/v1 */
  llamaServer: {
    baseUrl: (process.env.LLAMA_SERVER_BASE_URL ?? "").replace(/\/$/, ""),
    model: process.env.LLAMA_SERVER_MODEL ?? "local-model",
    apiKey: process.env.LLAMA_SERVER_API_KEY ?? "",
  },
  llm: {
    timeoutMs: clamp(readNumber("LLM_TIMEOUT_MS", 180000), 5000, 600000),
    /** 单次结构化调用最多尝试几次（含一次修复重试） */
    maxAttempts: clamp(readNumber("LLM_MAX_ATTEMPTS", 2), 1, 4),
  },
  extract: {
    timeoutMs: clamp(readNumber("EXTRACT_TIMEOUT_MS", 15000), 3000, 60000),
    articleMaxChars: clamp(readNumber("ARTICLE_MAX_CHARS", 5000), 1000, 40000),
    /** 证据定位率过低时，最多重抽几轮 */
    maxRounds: clamp(readNumber("EXTRACT_MAX_ROUNDS", 2), 1, 3),
    /** 定位率达到该值就不再重抽 */
    acceptCoverage: clamp(readNumber("EXTRACT_ACCEPT_COVERAGE", 0.7), 0, 1),
    /**
     * span 先行模式：把正文切成编号片段，让模型「先选片段再复制」。
     * 设为 off 可退回旧行为（直接给整篇正文，模型自己组织 evidence）。
     */
    spanMode: (process.env.EXTRACT_SPAN_MODE ?? "span").trim().toLowerCase() !== "off",
  },
} as const;

export function describeProvider(id: LlmProviderId): string {
  switch (id) {
    case "local":
      return "本地 GGUF (node-llama-cpp)";
    case "openai":
      return "OpenAI 兼容 API";
    case "llama_server":
      return "llama.cpp server";
  }
}
