import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { LlmError, StructuredOutputError } from "@/lib/llm";

export type ApiErrorBody = {
  error: string;
  code: string;
  detail?: string;
  hint?: string;
};

/**
 * 难点 5 的收尾：把内部错误翻译成用户能看懂的东西。
 * 尤其是「模型输出不是合法 JSON」——必须告诉用户是模型的问题、可以怎么补救，
 * 而不是只丢一个 500。
 */
export function errorResponse(error: unknown): NextResponse<ApiErrorBody> {
  if (error instanceof StructuredOutputError) {
    return NextResponse.json(
      {
        error: `${error.schemaName} 输出校验失败：模型没有给出符合结构要求的内容`,
        code: error.code,
        detail: error.issues.join("\n\n").slice(0, 1500),
        hint: "可以重试一次；本地小模型容易漏字段，建议换更大的 GGUF 或改用 OpenAI 兼容接口。",
      },
      { status: 422 },
    );
  }

  if (error instanceof LlmError) {
    const status =
      error.code === "PROVIDER_UNCONFIGURED" || error.code === "PROVIDER_LOCAL_MISSING"
        ? 503
        : error.code === "PROVIDER_TIMEOUT"
          ? 504
          : 502;
    return NextResponse.json(
      {
        error: error.message,
        code: error.code,
        detail: error.detail,
        hint: error.hint,
      },
      { status },
    );
  }

  if (error instanceof ZodError) {
    return NextResponse.json(
      {
        error: "请求或数据格式不合法",
        code: "INVALID_REQUEST",
        detail: error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n"),
      },
      { status: 400 },
    );
  }

  const message = error instanceof Error ? error.message : "未知错误";
  const isInputError =
    /只接受|请提供|请粘贴|正文太短|无法从该页面|抓取新闻失败|无法连接到该网站|连接该网站超时|域名无法解析/.test(
      message,
    ) || error instanceof SyntaxError;

  return NextResponse.json(
    { error: message, code: isInputError ? "INVALID_INPUT" : "INTERNAL_ERROR" },
    { status: isInputError ? 400 : 500 },
  );
}
