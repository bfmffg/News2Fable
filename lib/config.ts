import path from "node:path";
import { clamp } from "@/lib/utils";

export type LlmProvider = "local" | "openai" | "auto";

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

const providerRaw = process.env.LLM_PROVIDER ?? "local";
const provider: LlmProvider =
  providerRaw === "openai" || providerRaw === "auto" || providerRaw === "local"
    ? providerRaw
    : "local";

export const appConfig = {
  provider,
  llama: {
    modelPath: resolveModelPath(
      process.env.LLAMA_MODEL_PATH ?? "./models/qwen2.5-7b-instruct-q4_k_m.gguf",
    ),
    contextSize: clamp(readNumber("LLAMA_CONTEXT_SIZE", 4096), 512, 32768),
    gpuLayers: readNumber("LLAMA_GPU_LAYERS", 0),
    maxTokens: clamp(readNumber("LLAMA_MAX_TOKENS", 2048), 128, 8192),
    temperature: clamp(readNumber("LLAMA_TEMPERATURE", 0.4), 0, 1.5),
  },
  openai: {
    apiKey: process.env.OPENAI_API_KEY ?? "",
    baseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    model: process.env.OPENAI_MODEL ?? "gpt-4o-mini",
  },
  extract: {
    timeoutMs: clamp(readNumber("EXTRACT_TIMEOUT_MS", 15000), 3000, 60000),
    articleMaxChars: clamp(readNumber("ARTICLE_MAX_CHARS", 8000), 1000, 40000),
  },
} as const;

export function describeProvider(provider: "local" | "openai"): string {
  return provider === "local" ? "本地 GGUF (node-llama-cpp)" : "OpenAI 兼容 API";
}
