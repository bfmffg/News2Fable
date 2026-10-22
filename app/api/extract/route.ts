import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api-error";
import { articleFromPastedText, extractArticleFromUrl, extractFacts } from "@/lib/extractor";
import { ExtractRequestSchema, ExtractResponseSchema } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * 第一阶段：抓正文 → 抽事实（含原文证据定位）。
 * 这个路由不生成任何故事文本，确保「事实」不会被叙事需求污染。
 */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = ExtractRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "请求不合法", code: "INVALID_REQUEST" },
        { status: 400 },
      );
    }

    const article = parsed.data.url?.trim()
      ? await extractArticleFromUrl(parsed.data.url.trim())
      : articleFromPastedText({
          text: parsed.data.text ?? "",
          title: parsed.data.title,
        });

    const titledArticle = parsed.data.title?.trim()
      ? { ...article, title: parsed.data.title.trim() }
      : article;

    const { facts, meta } = await extractFacts(titledArticle);
    const payload = ExtractResponseSchema.parse({
      article: titledArticle,
      extracted_facts: facts,
      extraction: meta,
    });

    return NextResponse.json(payload);
  } catch (error) {
    return errorResponse(error);
  }
}
