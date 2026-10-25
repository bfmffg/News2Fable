import { existsSync } from "node:fs";
import { appConfig } from "@/lib/config";

/** 对 node-llama-cpp 做最小结构类型，避免未安装/未编译时卡死 TypeScript。 */
type LlamaSequence = {
  dispose?: () => void;
};

type LlamaChatSession = {
  prompt: (
    prompt: string,
    options?: {
      grammar?: unknown;
      maxTokens?: number;
      temperature?: number;
      /** DRY 惩罚：打断「同一串 token 原样重复」的复读（node-llama-cpp 运行时支持） */
      dryRepeatPenalty?: {
        strength: number;
        base?: number;
        allowedLength?: number;
        lastTokens?: number | null;
      };
    },
  ) => Promise<string>;
};

type LlamaCppModule = {
  getLlama: (options?: { gpu?: boolean | "auto" }) => Promise<LlamaInstance>;
  LlamaChatSession: new (options: {
    contextSequence: LlamaSequence;
    systemPrompt?: string;
  }) => LlamaChatSession;
};

type LlamaInstance = {
  loadModel: (options: {
    modelPath: string;
    gpuLayers?: number | "max";
  }) => Promise<LlamaModel>;
  createGrammarForJsonSchema: (schema: Record<string, unknown>) => Promise<unknown>;
};

type LlamaModel = {
  createContext: (options?: { contextSize?: number }) => Promise<LlamaContext>;
};

type LlamaContext = {
  getSequence: () => LlamaSequence;
};

type LlamaRuntime = {
  llama: LlamaInstance;
  model: LlamaModel;
  context: LlamaContext;
  module: LlamaCppModule;
};

type GlobalLlamaCache = typeof globalThis & {
  __news2fableLlama?: LlamaRuntime;
  __news2fableLlamaLoading?: Promise<LlamaRuntime>;
};

class AsyncMutex {
  private tail = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

const inferenceLock = new AsyncMutex();

function cache(): GlobalLlamaCache {
  return globalThis as GlobalLlamaCache;
}

export function localModelExists(modelPath = appConfig.llama.modelPath): boolean {
  return existsSync(modelPath);
}

/**
 * 单例加载 GGUF：进程内只 loadModel 一次。
 * 挂到 globalThis，避免 Next.js 热更新重复占显存/内存。
 * 没有模型文件时不会在启动阶段加载，只有真正推理才会走到这里。
 */
export async function getLlamaRuntime(): Promise<LlamaRuntime> {
  const g = cache();
  if (g.__news2fableLlama) return g.__news2fableLlama;
  if (g.__news2fableLlamaLoading) return g.__news2fableLlamaLoading;

  g.__news2fableLlamaLoading = (async () => {
    const modelPath = appConfig.llama.modelPath;
    if (!existsSync(modelPath)) {
      throw new Error(
        `找不到本地模型文件：${modelPath}。请把 GGUF 放到 models/ 并检查 LLAMA_MODEL_PATH，或设置 LLM_PROVIDER=openai 使用备用接口。`,
      );
    }

    let llamaCpp: LlamaCppModule;
    try {
      llamaCpp = (await import("node-llama-cpp")) as unknown as LlamaCppModule;
    } catch (error) {
      throw new Error(
        `无法加载 node-llama-cpp。可先用 OpenAI 兼容接口跑通流程；本地 GGUF 需要预编译二进制或 CMake + VS C++ 生成工具。原始错误：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const gpuLayers = appConfig.llama.gpuLayers;
    const llama = await llamaCpp.getLlama({
      gpu: gpuLayers === 0 ? false : "auto",
    });

    const model = await llama.loadModel({
      modelPath,
      gpuLayers: gpuLayers < 0 ? "max" : gpuLayers,
    });

    const context = await model.createContext({
      contextSize: appConfig.llama.contextSize,
    });

    const runtime: LlamaRuntime = { llama, model, context, module: llamaCpp };
    g.__news2fableLlama = runtime;
    return runtime;
  })();

  try {
    return await g.__news2fableLlamaLoading;
  } finally {
    g.__news2fableLlamaLoading = undefined;
  }
}

export async function completeWithLlama(input: {
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  jsonSchema?: Record<string, unknown>;
  /** 单次生成的 token 上限；不传则用 LLAMA_MAX_TOKENS */
  maxTokens?: number;
}): Promise<string> {
  return inferenceLock.run(async () => {
    const runtime = await getLlamaRuntime();
    const { LlamaChatSession } = runtime.module;
    const sequence = runtime.context.getSequence();

    try {
      const session = new LlamaChatSession({
        contextSequence: sequence,
        systemPrompt: input.systemPrompt,
      });

      let grammar: unknown;
      if (input.jsonSchema) {
        try {
          grammar = await runtime.llama.createGrammarForJsonSchema(input.jsonSchema);
        } catch {
          grammar = undefined;
        }
      }

      const reserved = 256;
      const maxTokens = Math.min(
        input.maxTokens ?? appConfig.llama.maxTokens,
        Math.max(256, appConfig.llama.contextSize - reserved),
      );

      return await session.prompt(input.userPrompt, {
        grammar,
        maxTokens,
        temperature: input.temperature,
        /**
         * 小模型（3B）很容易陷入复读：同一句话反复输出，一直烧到 maxTokens 才停，
         * 一次调用就能耗掉几分钟。DRY 惩罚专门打断「同一串 token 原样重复」，
         * allowedLength 留 3 个 token，正常的「图书馆」「孩子们」这类重复不受影响。
         */
        dryRepeatPenalty: { strength: 0.8, allowedLength: 3 },
      });
    } finally {
      sequence.dispose?.();
    }
  });
}

export function getLocalModelStatus(): {
  configuredPath: string;
  exists: boolean;
  loaded: boolean;
  contextSize: number;
  gpuLayers: number;
} {
  return {
    configuredPath: appConfig.llama.modelPath,
    exists: localModelExists(),
    loaded: Boolean(cache().__news2fableLlama),
    contextSize: appConfig.llama.contextSize,
    gpuLayers: appConfig.llama.gpuLayers,
  };
}
