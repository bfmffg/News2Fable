import path from "node:path";
import { appConfig, describeProvider, type LlmProviderId } from "@/lib/config";
import { completeWithLlama, localModelExists } from "@/lib/llama";

/**
 * 难点 5「可扩展的 LLM 调用层」。
 *
 * 上层（extractor / generator）只依赖 LlmProvider 接口，不认识具体后端：
 *   - local        进程内 node-llama-cpp
 *   - openai       任何 OpenAI 兼容云接口
 *   - llama_server llama.cpp server（同样是 /v1/chat/completions）
 * 换后端只改环境变量，调用逻辑不用动。
 */

export type LlmErrorCode =
  | "PROVIDER_UNCONFIGURED"
  | "PROVIDER_LOCAL_MISSING"
  | "PROVIDER_HTTP"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_EMPTY";

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly detail?: string;
  readonly hint?: string;

  constructor(code: LlmErrorCode, message: string, options?: { detail?: string; hint?: string }) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    this.detail = options?.detail;
    this.hint = options?.hint;
  }
}

export type LlmRequest = {
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  maxTokens?: number;
  /** 传给本地语法的 JSON Schema；OpenAI 兼容后端只用来决定是否开 json_object */
  jsonSchema?: Record<string, unknown>;
  /** 是否要求后端返回 JSON 对象（部分后端不支持，会自动降级） */
  jsonMode?: boolean;
};

export type LlmResult = {
  text: string;
  provider: LlmProviderId;
  model: string;
  durationMs: number;
};

export type LlmProvider = {
  id: LlmProviderId;
  label: string;
  model: string;
  complete(request: LlmRequest): Promise<LlmResult>;
};

/* ------------------------------------------------------------------ *
 * OpenAI 兼容实现（openai 与 llama_server 共用）
 * ------------------------------------------------------------------ */

type CompatOptions = {
  id: LlmProviderId;
  baseUrl: string;
  apiKey: string;
  model: string;
};

function createCompatProvider(options: CompatOptions): LlmProvider {
  const label = describeProvider(options.id);

  async function callOnce(request: LlmRequest, jsonMode: boolean): Promise<string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    // llama.cpp server 默认不需要鉴权，空 key 时不要发 Authorization
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

    const body: Record<string, unknown> = {
      model: options.model,
      temperature: request.temperature,
      stream: false,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.userPrompt },
      ],
    };
    if (jsonMode) body.response_format = { type: "json_object" };
    if (request.maxTokens) body.max_tokens = request.maxTokens;

    let response: Response;
    try {
      response = await fetch(`${options.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(appConfig.llm.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new LlmError(
          "PROVIDER_TIMEOUT",
          `${label} 调用超时（${Math.round(appConfig.llm.timeoutMs / 1000)}s）`,
          { hint: "可以在 .env.local 调大 LLM_TIMEOUT_MS，或换更小的模型。" },
        );
      }
      throw new LlmError("PROVIDER_HTTP", `无法连接 ${label}：${options.baseUrl}`, {
        detail: error instanceof Error ? error.message : String(error),
        hint:
          options.id === "llama_server"
            ? "确认 llama-server 已启动，且 LLAMA_SERVER_BASE_URL 指向 .../v1。"
            : "检查网络、代理与 OPENAI_BASE_URL。",
      });
    }

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 600);
      // 部分 llama.cpp / 兼容实现不认 response_format，降级重试一次
      if (jsonMode && response.status === 400 && /response_format|json_object/i.test(detail)) {
        return callOnce(request, false);
      }
      throw new LlmError("PROVIDER_HTTP", `${label} 返回 ${response.status}`, {
        detail,
        hint:
          response.status === 401
            ? "鉴权失败，检查 API Key。"
            : response.status === 404
              ? "接口路径不对，baseUrl 通常应以 /v1 结尾。"
              : undefined,
      });
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      error?: { message?: string };
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new LlmError("PROVIDER_EMPTY", `${label} 没有返回内容`, {
        detail: data.error?.message,
        hint: "模型可能被截断或触发了内容过滤，可以重试一次。",
      });
    }
    return content;
  }

  return {
    id: options.id,
    label,
    model: options.model,
    async complete(request) {
      const started = Date.now();
      const text = await callOnce(request, request.jsonMode !== false);
      return { text, provider: options.id, model: options.model, durationMs: Date.now() - started };
    },
  };
}

/* ------------------------------------------------------------------ *
 * 本地 GGUF 实现
 * ------------------------------------------------------------------ */

function createLocalProvider(): LlmProvider {
  return {
    id: "local",
    label: describeProvider("local"),
    model: path.basename(appConfig.llama.modelPath),
    async complete(request) {
      const started = Date.now();
      if (!localModelExists()) {
        throw new LlmError("PROVIDER_LOCAL_MISSING", "找不到本地 GGUF 模型文件", {
          detail: appConfig.llama.modelPath,
          hint: "把 GGUF 放进项目的 models/ 目录，或把 LLAMA_MODEL_PATH 写成完整路径（分片模型要指向第一片 xxx-00001-of-0000N.gguf）；也可以改用 LLM_PROVIDER=llama_server / openai。",
        });
      }
      const text = await completeWithLlama({
        systemPrompt: request.systemPrompt,
        userPrompt: request.userPrompt,
        temperature: request.temperature,
        jsonSchema: request.jsonSchema,
        maxTokens: request.maxTokens,
      });
      if (!text.trim()) {
        throw new LlmError("PROVIDER_EMPTY", "本地模型没有返回内容");
      }
      return {
        text,
        provider: "local",
        model: path.basename(appConfig.llama.modelPath),
        durationMs: Date.now() - started,
      };
    },
  };
}

/* ------------------------------------------------------------------ *
 * 解析与注册
 * ------------------------------------------------------------------ */

export function resolveProviderId(): LlmProviderId {
  const configured = appConfig.provider;

  if (configured === "openai") {
    if (!appConfig.openai.apiKey) {
      throw new LlmError("PROVIDER_UNCONFIGURED", "已选择 OpenAI 兼容接口，但未设置 OPENAI_API_KEY", {
        hint: "在 .env.local 填 OPENAI_API_KEY，或改回 LLM_PROVIDER=local。",
      });
    }
    return "openai";
  }

  if (configured === "llama_server") {
    if (!appConfig.llamaServer.baseUrl) {
      throw new LlmError("PROVIDER_UNCONFIGURED", "已选择 llama.cpp server，但未设置 LLAMA_SERVER_BASE_URL", {
        hint: "示例：LLAMA_SERVER_BASE_URL=http://127.0.0.1:8080/v1",
      });
    }
    return "llama_server";
  }

  if (configured === "local") return "local";

  // auto：本地 GGUF > 云接口 > llama.cpp server
  if (localModelExists()) return "local";
  if (appConfig.openai.apiKey) return "openai";
  if (appConfig.llamaServer.baseUrl) return "llama_server";
  throw new LlmError("PROVIDER_UNCONFIGURED", "没有可用的模型后端", {
    hint: "放一个 GGUF 到 models/，或配置 OPENAI_API_KEY / LLAMA_SERVER_BASE_URL。",
  });
}

export function getProvider(): LlmProvider {
  const id = resolveProviderId();
  if (id === "local") return createLocalProvider();
  if (id === "llama_server") {
    return createCompatProvider({
      id: "llama_server",
      baseUrl: appConfig.llamaServer.baseUrl,
      apiKey: appConfig.llamaServer.apiKey,
      model: appConfig.llamaServer.model,
    });
  }
  return createCompatProvider({
    id: "openai",
    baseUrl: appConfig.openai.baseUrl,
    apiKey: appConfig.openai.apiKey,
    model: appConfig.openai.model,
  });
}

export function getProviderStatusList(): Array<{
  id: LlmProviderId;
  label: string;
  ready: boolean;
  detail: string;
}> {
  return [
    {
      id: "local",
      label: describeProvider("local"),
      ready: localModelExists(),
      detail: appConfig.llama.modelPath,
    },
    {
      id: "openai",
      label: describeProvider("openai"),
      ready: Boolean(appConfig.openai.apiKey),
      detail: `${appConfig.openai.baseUrl} · ${appConfig.openai.model}`,
    },
    {
      id: "llama_server",
      label: describeProvider("llama_server"),
      ready: Boolean(appConfig.llamaServer.baseUrl),
      detail: appConfig.llamaServer.baseUrl || "未配置 LLAMA_SERVER_BASE_URL",
    },
  ];
}
