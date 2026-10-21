import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { appConfig } from "@/lib/config";
import { completeJson, temperatureForFidelity } from "@/lib/llm";
import {
  buildFactExtractionSystemPrompt,
  buildFactExtractionUserPrompt,
} from "@/lib/prompts";
import {
  ArticleSchema,
  EXTRACT_FACTS_JSON_SCHEMA,
  ExtractedFactsSchema,
  type Article,
  type ExtractedFacts,
} from "@/lib/types";
import { isHttpUrl, truncateText } from "@/lib/utils";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

export async function extractArticleFromUrl(url: string): Promise<Article> {
  if (!isHttpUrl(url)) {
    throw new Error("只接受 http/https 链接");
  }

  const response = await fetch(url, {
    headers: {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(appConfig.extract.timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`抓取新闻失败（HTTP ${response.status}）。请改用粘贴正文。`);
  }

  const html = await response.text();
  const dom = new JSDOM(html, { url });
  const parsed = new Readability(dom.window.document).parse();

  const content = parsed?.textContent?.replace(/\u00a0/g, " ").trim();
  if (!content || content.length < 40) {
    throw new Error("无法从该页面提取正文（可能是付费墙、反爬或非文章页）。请粘贴文本。");
  }

  return ArticleSchema.parse({
    title: parsed?.title?.trim() || "未命名新闻",
    content: truncateText(content, appConfig.extract.articleMaxChars),
    byline: parsed?.byline ?? undefined,
    excerpt: parsed?.excerpt ?? undefined,
    sourceUrl: url,
  });
}

export function articleFromPastedText(input: { text: string; title?: string }): Article {
  const content = truncateText(input.text, appConfig.extract.articleMaxChars);
  if (content.length < 20) {
    throw new Error("正文太短，请粘贴完整新闻");
  }
  return ArticleSchema.parse({
    title: input.title?.trim() || inferTitle(content),
    content,
  });
}

function inferTitle(content: string): string {
  const firstLine = content.split("\n").map((line) => line.trim()).find(Boolean);
  if (firstLine && firstLine.length <= 40) return firstLine;
  return firstLine ? firstLine.slice(0, 32) : "未命名新闻";
}

/** 第一阶段：只抽事实，不写故事。 */
export async function extractFacts(article: Article): Promise<ExtractedFacts> {
  return completeJson({
    schemaName: "ExtractedFacts",
    schema: ExtractedFactsSchema,
    jsonSchema: EXTRACT_FACTS_JSON_SCHEMA,
    systemPrompt: buildFactExtractionSystemPrompt(),
    userPrompt: buildFactExtractionUserPrompt({
      title: article.title,
      content: article.content,
    }),
    temperature: temperatureForFidelity(100, 0.15),
  });
}
