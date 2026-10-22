import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { appConfig } from "@/lib/config";
import { verifyDraft } from "@/lib/grounding";
import { completeJson } from "@/lib/llm";
import {
  buildFactExtractionRetryPrompt,
  buildFactExtractionSystemPrompt,
  buildFactExtractionUserPrompt,
} from "@/lib/prompts";
import {
  ArticleSchema,
  EXTRACT_FACTS_JSON_SCHEMA,
  ExtractedFactsSchema,
  FactDraftSchema,
  type Article,
  type ExtractedFacts,
  type ExtractionMeta,
  type FactDraft,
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

/**
 * 难点 1：抽取阶段的业务校验。
 * JSON 合法不等于抽取合格，这里补三条硬要求，不满足就带着问题让模型重出。
 */
function validateDraft(draft: FactDraft): string[] {
  const issues: string[] = [];

  if (draft.entities.length === 0) {
    issues.push("entities 不能为空：至少要列出事件中的关键实体。");
  }
  if (draft.core_event.trim().length < 12) {
    issues.push("core_event 太短，请用 2-3 句客观陈述核心事件。");
  }

  const evidenceBearing = [
    ...draft.entities.map((item) => ({ label: `实体「${item.name}」`, evidence: item.evidence })),
    ...draft.timeline.map((item) => ({ label: `时间线「${item.event.slice(0, 20)}」`, evidence: item.evidence })),
    ...draft.numbers.map((item) => ({ label: `数字「${item.value}${item.unit}」`, evidence: item.evidence })),
    ...draft.causal_links.map((item) => ({ label: `因果「${item.cause.slice(0, 16)}」`, evidence: item.evidence })),
  ];
  const missing = evidenceBearing.filter((item) => !item.evidence.trim());
  // 允许个别条目缺证据（后续会被标为 unverified），但超过一半说明模型在凭印象写
  if (evidenceBearing.length > 0 && missing.length * 2 > evidenceBearing.length) {
    issues.push(
      `超过一半的条目缺少 evidence（必须是原文逐字片段）：${missing
        .slice(0, 8)
        .map((item) => item.label)
        .join("、")}`,
    );
  }

  return issues;
}

export type ExtractionResult = {
  facts: ExtractedFacts;
  meta: ExtractionMeta;
};

/**
 * 难点 1 的完整实现：抽取 → 服务端回原文定位 → 定位率不够就带着"错在哪"重抽。
 *
 * 注意这里不做任何故事化，输出只有事实。
 */
export async function extractFacts(article: Article): Promise<ExtractionResult> {
  const started = Date.now();
  const maxRounds = appConfig.extract.maxRounds;
  const warnings: string[] = [];

  let facts: ExtractedFacts | null = null;
  let attemptsTotal = 0;
  let rounds = 0;
  let provider = "";
  let model = "";
  let previousRaw = "";
  let lastUnverified: string[] = [];

  for (let round = 1; round <= maxRounds; round += 1) {
    rounds = round;

    const result = await completeJson<FactDraft>({
      schemaName: "FactDraft",
      schema: FactDraftSchema,
      jsonSchema: EXTRACT_FACTS_JSON_SCHEMA,
      systemPrompt: buildFactExtractionSystemPrompt(),
      userPrompt:
        round === 1
          ? buildFactExtractionUserPrompt({ title: article.title, content: article.content })
          : buildFactExtractionRetryPrompt({
              title: article.title,
              content: article.content,
              unverified: lastUnverified,
              previous: previousRaw,
            }),
      // 抽取要稳定，不要创意
      temperature: 0.1,
      validate: validateDraft,
    });

    attemptsTotal += result.attempts;
    provider = result.provider;
    model = result.model;
    previousRaw = result.raw.slice(0, 2500);

    const verified = verifyDraft(result.data, article.content);
    facts = verified.facts;
    lastUnverified = verified.unverifiedEvidence;

    if (facts.grounding.coverage >= appConfig.extract.acceptCoverage) break;
    if (round < maxRounds) {
      warnings.push(
        `第 ${round} 轮证据定位率 ${Math.round(facts.grounding.coverage * 100)}%，低于 ${Math.round(
          appConfig.extract.acceptCoverage * 100,
        )}%，已带着未命中清单重抽。`,
      );
    }
  }

  if (!facts) {
    throw new Error("事实抽取没有产出结果");
  }

  const finalFacts = ExtractedFactsSchema.parse(facts);
  return {
    facts: finalFacts,
    meta: {
      rounds,
      attempts: attemptsTotal,
      provider,
      model,
      duration_ms: Date.now() - started,
      warnings: [...warnings, ...finalFacts.grounding.warnings],
    },
  };
}
