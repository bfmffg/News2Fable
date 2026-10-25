import { existsSync, readdirSync } from "node:fs";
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

/**
 * 把 LLAMA_MODEL_PATH 解析成真实文件路径。
 *
 * 踩过的坑：Windows 上 `path.isAbsolute("/models/x.gguf")` 会返回 **true**，
 * 于是 `/models/x.gguf` 被当成「当前盘根目录下的 models」，`existsSync` 永远失败，
 * 界面报「找不到本地 GGUF 模型文件」——但文件其实就躺在项目里的 models/ 下。
 *
 * 所以 Windows 下：有盘符（C:\）或 UNC（\\server\）才算绝对路径，
 * 其余以 `/` 或 `\` 开头的写法按「项目根目录相对路径」处理；
 * Linux/macOS 保持原语义（Docker 里 `/models` 确实是绝对路径）。
 */
function resolveModelPath(raw: string): string {
  const value = raw.trim() || "./models/qwen2.5-7b-instruct-q4_k_m.gguf";
  const hasDrive = /^[a-zA-Z]:[\\/]/.test(value);
  const isUnc = value.startsWith("\\\\");

  if (process.platform === "win32") {
    if (hasDrive || isUnc) return path.normalize(value);
    return path.resolve(process.cwd(), value.replace(/^[\\/]+/, ""));
  }

  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

/**
 * 配置的模型不存在时，退一步在 models/ 里找一个可用的 GGUF。
 * 分片模型（xxx-00001-of-00002.gguf）只认第一片，node-llama-cpp 会自己拼后面的。
 */
function discoverModelInModelsDir(): string | null {
  try {
    const dir = path.resolve(process.cwd(), "models");
    const files = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".gguf"));
    if (files.length === 0) return null;
    const firstShard = files.find((name) => /-00001-of-\d+\.gguf$/i.test(name));
    const chosen = firstShard ?? files.sort()[0];
    console.warn(`[news2fable] LLAMA_MODEL_PATH 指向的文件不存在，已自动使用 models/${chosen}`);
    return path.join(dir, chosen);
  } catch {
    return null;
  }
}

const providerRaw = (process.env.LLM_PROVIDER ?? "local").trim();
const provider: LlmProviderConfig =
  providerRaw === "openai" || providerRaw === "auto" || providerRaw === "local" || providerRaw === "llama_server"
    ? providerRaw
    : "local";

export const appConfig = {
  provider,
  llama: {
    modelPath: (() => {
      const resolved = resolveModelPath(
        process.env.LLAMA_MODEL_PATH ?? "./models/qwen2.5-7b-instruct-q4_k_m.gguf",
      );
      if (existsSync(resolved)) return resolved;
      // 路径写错/文件改名时兜底：models/ 里有什么就用什么，避免整条链路不可用
      return discoverModelInModelsDir() ?? resolved;
    })(),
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
