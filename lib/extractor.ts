import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { appConfig } from "@/lib/config";
import { numberForms, normalizeForMatch, verifyDraft } from "@/lib/grounding";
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

/* ------------------------------------------------------------------ *
 * 抽取草稿的业务校验
 * ------------------------------------------------------------------ */

const PLACEHOLDER_EVIDENCE = /(……|\.\.\.|原文未|未提及|无明确|不详|此处省略|（略）|\(略\))/;
/** evidence 归一化后的合理长度区间（字符数）。太短无法核对，太长多半是整段抄录。 */
const EVIDENCE_MIN = 8;
const EVIDENCE_MAX = 120;

type EvidenceItem = {
  label: string;
  evidence: string;
  /** 数字类事实需要额外确认 evidence 里出现了这个数字 */
  numberValue?: string;
  numberUnit?: string;
};

function collectEvidence(draft: FactDraft): EvidenceItem[] {
  return [
    ...draft.entities.map((item) => ({ label: `实体「${item.name}」`, evidence: item.evidence })),
    ...draft.timeline.map((item) => ({
      label: `时间线「${item.event.slice(0, 20)}」`,
      evidence: item.evidence,
    })),
    ...draft.numbers.map((item) => ({
      label: `数字「${item.value}${item.unit}」`,
      evidence: item.evidence,
      numberValue: item.value,
      numberUnit: item.unit,
    })),
    ...draft.causal_links.map((item) => ({
      label: `因果「${item.cause.slice(0, 16)}」`,
      evidence: item.evidence,
    })),
    ...draft.disputes.map((item) => ({
      label: `争议「${item.topic.slice(0, 16)}」`,
      evidence: item.evidence,
    })),
  ];
}

/**
 * 难点 1：抽取阶段的业务校验（结构化输出合格 ≠ 抽取合格）。
 *
 * 这一层只做「不依赖原文就能判断」的硬约束，目的是在 verifyDraft 之前就挡掉
 * 明显的糊弄式输出（空证据、占位符、把整段话抄成一条证据、数字和证据对不上）。
 * 依赖原文的逐字定位交给 verifyDraft —— 那里有全文，可以给出「原文其实这么写」。
 */
function validateDraft(draft: FactDraft): string[] {
  const issues: string[] = [];

  if (draft.entities.length === 0) {
    issues.push("entities 不能为空：至少要列出事件中的关键实体。");
  }
  if (draft.core_event.trim().length < 12) {
    issues.push("core_event 太短，请用 2-3 句客观陈述核心事件。");
  }

  const items = collectEvidence(draft);
  const missing = items.filter((item) => !item.evidence.trim());
  // 允许个别条目缺证据（后续会被标为 unverified），但超过一半说明模型在凭印象写
  if (items.length > 0 && missing.length * 2 > items.length) {
    issues.push(
      `超过一半的条目缺少 evidence（必须是原文逐字片段）：${missing
        .slice(0, 8)
        .map((item) => item.label)
        .join("、")}`,
    );
  }

  const placeholders = items.filter(
    (item) => item.evidence.trim() && PLACEHOLDER_EVIDENCE.test(item.evidence),
  );
  if (placeholders.length > 0) {
    issues.push(
      `evidence 里出现了省略号/占位符，这不是原文片段：${placeholders
        .slice(0, 6)
        .map((item) => item.label)
        .join("、")}。请复制完整连续的一句原文。`,
    );
  }

  const tooShort = items.filter((item) => {
    const length = normalizeForMatch(item.evidence).length;
    return item.evidence.trim().length > 0 && length < EVIDENCE_MIN;
  });
  if (tooShort.length * 3 > Math.max(1, items.length)) {
    issues.push(
      `太多 evidence 短于 ${EVIDENCE_MIN} 个字，无法核对：${tooShort
        .slice(0, 6)
        .map((item) => item.label)
        .join("、")}。请给出完整的原文句子片段。`,
    );
  }

  const tooLong = items.filter(
    (item) => normalizeForMatch(item.evidence).length > EVIDENCE_MAX,
  );
  if (tooLong.length > 0) {
    issues.push(
      `evidence 过长（超过 ${EVIDENCE_MAX} 字），请只截取能支撑该事实的那一句：${tooLong
        .slice(0, 4)
        .map((item) => item.label)
        .join("、")}`,
    );
  }

  // 数字与证据必须自洽：证据里都没有这个数字，说明数字是从别处搬来的
  const numberMismatch = items.filter((item) => {
    if (!item.numberValue) return false;
    const forms = numberForms(item.numberValue, item.numberUnit ?? "");
    const evidenceNorm = normalizeForMatch(item.evidence);
    return forms.length > 0 && !forms.some((form) => form && evidenceNorm.includes(form));
  });
  if (numberMismatch.length > 0) {
    issues.push(
      `以下数字的 evidence 里找不到这个数字本身，请换成包含该数字的原文片段，或删掉这条数字：${numberMismatch
        .slice(0, 6)
        .map((item) => item.label)
        .join("、")}`,
    );
  }

  // 同一条证据被复用到很多事实 → 模型在用一句话兜所有条目
  const reuse = new Map<string, number>();
  for (const item of items) {
    const key = normalizeForMatch(item.evidence);
    if (!key) continue;
    reuse.set(key, (reuse.get(key) ?? 0) + 1);
  }
  const overused = [...reuse.entries()].filter(([, count]) => count >= 4);
  if (overused.length > 0) {
    issues.push(
      "有同一条 evidence 被复用在 4 条以上事实上，说明没有为每条事实单独定位原文。请为每条事实分别引用对应的原文片段。",
    );
  }

  return issues;
}

export type ExtractionResult = {
  facts: ExtractedFacts;
  meta: ExtractionMeta;
};

/**
 * 难点 1 的完整实现：抽取 → 服务端回原文做逐字定位 → 定位率不够就带着「错在哪 + 原文怎么写的」重抽。
 *
 * 注意这里不做任何故事化，输出只有事实。
 */
export async function extractFacts(article: Article): Promise<ExtractionResult> {
  const started = Date.now();
  const maxRounds = appConfig.extract.maxRounds;
  const warnings: string[] = [];

  /** 保留「定位率最高」的一轮，而不是最后一轮：重抽有可能越抽越差 */
  let best: { facts: ExtractedFacts; unverified: string[]; coverage: number } | null = null;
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
    const coverage = verified.facts.grounding.coverage;
    lastUnverified = verified.unverifiedEvidence;

    const better =
      !best ||
      coverage > best.coverage ||
      (coverage === best.coverage && lastUnverified.length < best.unverified.length);
    if (better) {
      best = { facts: verified.facts, unverified: lastUnverified, coverage };
    }

    if (coverage >= appConfig.extract.acceptCoverage) break;
    if (round < maxRounds) {
      warnings.push(
        `第 ${round} 轮证据定位率 ${Math.round(coverage * 100)}%，低于 ${Math.round(
          appConfig.extract.acceptCoverage * 100,
        )}%，已带着未命中清单重抽。`,
      );
    }
  }

  if (!best) {
    throw new Error("事实抽取没有产出结果");
  }

  const facts = best.facts;
  const accept = appConfig.extract.acceptCoverage;
  if (facts.grounding.total === 0) {
    warnings.push("抽取结果里没有任何可回原文核对的事实，建议换一段新闻正文重试。");
  } else if (best.coverage < accept) {
    const unverifiedCount = facts.grounding.total - facts.grounding.verified;
    warnings.push(
      `多轮抽取后证据定位率仍只有 ${Math.round(best.coverage * 100)}%（目标 ${Math.round(
        accept * 100,
      )}%）。已保留定位率最高的一轮；${unverifiedCount} 条未定位事实会标黄，并在生成阶段被排除。`,
    );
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
