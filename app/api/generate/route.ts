import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api-error";
import { generateFable } from "@/lib/generator";
import { GenerateRequestSchema } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * 第二阶段：只接受已抽取的事实。
 * 生成提示词里只会出现 extracted_facts（以及标题），原文正文不会进入模型上下文，
 * 从流程上保证模型无法"回头读新闻"另编事实。
 */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = GenerateRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "请求不合法", code: "INVALID_REQUEST" },
        { status: 400 },
      );
    }

    const result = await generateFable(parsed.data);
    return NextResponse.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
