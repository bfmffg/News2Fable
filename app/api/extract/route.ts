import { NextResponse } from "next/server";
import { articleFromPastedText, extractArticleFromUrl, extractFacts } from "@/lib/extractor";
import { ExtractRequestSchema, ExtractResponseSchema } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = ExtractRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "请求不合法" },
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

    const extracted_facts = await extractFacts(titledArticle);
    const payload = ExtractResponseSchema.parse({ article: titledArticle, extracted_facts });
    return NextResponse.json(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : "抽取失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
