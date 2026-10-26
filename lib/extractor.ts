import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { appConfig } from "@/lib/config";
import {
  buildArticleSpans,
  numberForms,
  normalizeForMatch,
  renderSpans,
  verifyDraft,
  type ArticleSpan,
} from "@/lib/grounding";
import { z } from "zod";
import { completeJson, resolveProvider, type OutputSchema } from "@/lib/llm";
import {
  buildFactExtractionRetryPrompt,
  buildFactExtractionSystemPrompt,
  buildFactExtractionUserPrompt,
  buildSplitExtractionSystemPrompt,
  buildSplitExtractionUserPrompt,
  type SplitExtractionPart,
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

/* ------------------------------------------------------------------ *
 * DNS over HTTPS 回退
 *
 * 为什么需要：Chrome 默认开启 Secure DNS（DoH），能拿到真实 IP；
 * 服务端的 Node fetch 走系统 DNS，在国内常被污染（域名被解析到无关 IP）或直接
 * NXDOMAIN，于是出现「浏览器明明能打开，程序却抓不到」。
 * 这里只在系统 DNS 失败时回落到 DoH，正常站点的速度不受影响。
 * ------------------------------------------------------------------ */

const DOH_ENDPOINTS = ["https://dns.alidns.com/resolve", "https://doh.pub/dns-query"];
const dohCache = new Map<string, string[]>();

async function resolveViaDoH(hostname: string): Promise<string[]> {
  const cached = dohCache.get(hostname);
  if (cached) return cached;
  for (const endpoint of DOH_ENDPOINTS) {
    try {
      const response = await fetch(`${endpoint}?name=${encodeURIComponent(hostname)}&type=A`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(4000),
      });
      const payload = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
      const ips = (payload.Answer ?? []).filter((item) => item.type === 1).map((item) => item.data);
      if (ips.length > 0) {
        dohCache.set(hostname, ips);
        return ips;
      }
    } catch {
      // 换下一个 DoH 服务
    }
  }
  return [];
}

/** 系统 DNS 优先，失败（ENOTFOUND / 被污染）时回落到 DoH。 */
function lookupWithDoH(
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address?: string, family?: number) => void,
): void {
  // 固定按「单个 IPv4」返回：Node 20+ 默认 autoSelectFamily 会用 all:true 回调数组，
  // 不关掉的话自定义 lookup 会拿到/传错参数格式。
  dns.lookup(hostname, { ...options, all: false, family: 4 }, (error, address, family) => {
    if (!error && typeof address === "string" && address.length > 0) {
      callback(null, address, family);
      return;
    }
    void resolveViaDoH(hostname).then((ips) => {
      if (ips.length > 0) {
        console.log(`[news2fable] 系统 DNS 解析 ${hostname} 失败，已改用 DoH → ${ips[0]}`);
        callback(null, ips[0], 4);
      } else {
        callback(error ?? new Error(`DNS 解析失败：${hostname}`));
      }
    });
  });
}

const dohAgents = {
  https: new https.Agent({ lookup: lookupWithDoH as never, keepAlive: false }),
  http: new http.Agent({ lookup: lookupWithDoH as never, keepAlive: false }),
};

type FetchedPage = {
  status: number;
  statusText: string;
  body: string;
  finalUrl: string;
  location?: string;
};

/** 带 DoH 回退的 GET，手动跟随最多 3 次重定向。 */
async function fetchWithDoH(url: string, headers: Record<string, string>): Promise<FetchedPage> {
  let current = url;
  for (let hop = 0; hop <= 3; hop += 1) {
    const target = new URL(current);
    const client = target.protocol === "http:" ? http : https;
    const agent = target.protocol === "http:" ? dohAgents.http : dohAgents.https;

    const page = await new Promise<FetchedPage>((resolve, reject) => {
      // 三个选项都是必要的，缺一个就会被某些链路重置连接：
      //   family/autoSelectFamily：让自定义 lookup 走「单个 IPv4」回调格式；
      //   ALPNProtocols：不带 ALPN 扩展时，部分 CDN/中间设备会直接 RST（实测 ECONNRESET 42ms）。
      const request = client.request(
        current,
        {
          method: "GET",
          headers,
          agent,
          family: 4,
          autoSelectFamily: false,
          ALPNProtocols: ["h2", "http/1.1"],
        } as http.RequestOptions,
        (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk as Buffer));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            statusText: response.statusMessage ?? "",
            body: Buffer.concat(chunks).toString("utf8"),
            finalUrl: current,
            location: response.headers.location,
          }),
        );
      });
      request.setTimeout(appConfig.extract.timeoutMs, () => request.destroy(new Error("请求超时")));
      request.on("error", reject);
      request.end();
    });

    if ([301, 302, 303, 307, 308].includes(page.status) && page.location) {
      current = new URL(page.location, current).toString();
      continue;
    }
    return page;
  }
  throw new Error("重定向次数过多，无法抓取该页面");
}

export async function extractArticleFromUrl(url: string): Promise<Article> {
  if (!isHttpUrl(url)) {
    throw new Error("只接受 http/https 链接");
  }

  let response: FetchedPage;
  try {
    response = await fetchWithDoH(url, {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    });
  } catch (error) {
    // 网络层失败（DNS 被污染 / 连接超时 / 被重置）在墙内外网站都很常见，
    // 必须把「为什么抓不到」说清楚，并指一条能走通的路，而不是丢一个 fetch failed。
    const code =
      (error as NodeJS.ErrnoException | undefined)?.code ??
      (error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code;
    if (code === "ENOTFOUND") {
      throw new Error(
        "这个域名无法解析（DNS 查不到记录），链接可能已经失效或抄写有误。请检查链接，或直接把正文粘贴到「粘贴文本」页签。",
      );
    }
    const timedOut =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ||
      (error instanceof Error && error.message === "请求超时");
    throw new Error(
      timedOut
        ? `连接该网站超时（${Math.round(appConfig.extract.timeoutMs / 1000)} 秒内没有响应）。如果当前网络无法直接访问该站点，请把正文粘贴到「粘贴文本」页签。`
        : "无法连接到该网站（DNS 解析失败或连接被拦截，常见于需要代理的境外站点）。请直接把正文粘贴到「粘贴文本」页签。",
    );
  }

  if (response.status >= 400) {
    throw new Error(
      `抓取新闻失败（HTTP ${response.status}）。该站点可能拒绝了非浏览器访问，请改用粘贴正文。`,
    );
  }

  const html = response.body;
  const dom = new JSDOM(html, { url: response.finalUrl });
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
    sourceUrl: response.finalUrl,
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
  /** 模型标注的片段编号（span 先行模式） */
  span: string;
  /** 数字类事实需要额外确认 evidence 里出现了这个数字 */
  numberValue?: string;
  numberUnit?: string;
};

function collectEvidence(draft: FactDraft): EvidenceItem[] {
  return [
    ...draft.entities.map((item) => ({
      label: `实体「${item.name}」`,
      evidence: item.evidence,
      span: item.span,
    })),
    ...draft.timeline.map((item) => ({
      label: `时间线「${item.event.slice(0, 20)}」`,
      evidence: item.evidence,
      span: item.span,
    })),
    ...draft.numbers.map((item) => ({
      label: `数字「${item.value}${item.unit}」`,
      evidence: item.evidence,
      span: item.span,
      numberValue: item.value,
      numberUnit: item.unit,
    })),
    ...draft.causal_links.map((item) => ({
      label: `因果「${item.cause.slice(0, 16)}」`,
      evidence: item.evidence,
      span: item.span,
    })),
    ...draft.disputes.map((item) => ({
      label: `争议「${item.topic.slice(0, 16)}」`,
      evidence: item.evidence,
      span: item.span,
    })),
  ];
}

/**
 * 难点 1：抽取阶段的业务校验（结构化输出合格 ≠ 抽取合格）。
 *
 * 这一层只做「不依赖原文就能判断」的硬约束，目的是在 verifyDraft 之前就挡掉
 * 明显的糊弄式输出（空证据、占位符、把整段话抄成一条证据、数字和证据对不上）。
 * 依赖原文的逐字定位交给 verifyDraft —— 那里有全文，可以给出「原文其实这么写」。
 *
 * span 先行模式下额外核对片段编号：编号必须是服务端真实切出来的那些，
 * 编一个不存在的编号说明模型没有真的去选片段。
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

  // span 先行：编号只作为定位提示，**绝不作为校验门槛**。
  // 小模型（3B 及以下）经常把原文整句填进 span，或者照着提示里的示例编出 S12/S13
  // 这种不存在的编号；如果因此判失败，整条链路就会 422、用户什么也拿不到。
  // 真正的把关交给 verifyDraft 的逐字对齐，这里不返回任何 span 相关 issue。
  return issues;
}

export type ExtractionResult = {
  facts: ExtractedFacts;
  meta: ExtractionMeta;
};

/**
 * 难点 1 的完整实现：抽取 → 服务端回原文做逐字定位 → 定位率不够就带着「错在哪 + 原文怎么写的」重抽。
 *
 * 「span 先行」：默认先把正文切成编号片段，让模型做「选片段 + 复制」而不是「读一遍自己写」。
 * 这是把 verbatim-rag 的思路前移到生成端 —— 先锁定 span，evidence 才有可能是逐字的。
 * 设置 EXTRACT_SPAN_MODE=off 可退回「直接给整篇正文」的旧行为。
 *
 * 注意这里不做任何故事化，输出只有事实。
 */
/**
 * 抽取最多 2 轮：初抽 + 1 次重抽。
 * 本地小模型重抽的收益衰减很快，多轮只会拖长响应；两轮仍不达标就走降级（标黄 + 生成阶段排除）。
 */
const MAX_EXTRACT_ROUNDS = 2;

/* ------------------------------------------------------------------ *
 * 分字段抽取（本地小模型专用）
 *
 * 一次填 6 个数组对 3B 太难：实测它会给出空 entities、把 16.4% 当成实体、
 * evidence 只写一个数字。拆成 3 次调用、每次只填 1–2 个格子后，同一个模型
 * 能准确给出「詹宇波 / 上海社会科学院经济研究所」+ 逐字 evidence。
 * 代价是 3 次调用（串行），但每次输出都短，总耗时和原来两轮重试差不多。
 * ------------------------------------------------------------------ */

const ENTITY_DRAFT_SCHEMA = FactDraftSchema.shape.entities.element;

const SPLIT_FIELD_KEYS: Record<SplitExtractionPart, string[]> = {
  overview: ["headline", "core_event"],
  entities: ["entities"],
  facts: ["numbers", "timeline"],
  relations: ["causal_links", "disputes"],
};

const SPLIT_ZOD_SCHEMAS = {
  overview: z.object({
    headline: z.string().min(1),
    core_event: z.string().min(1),
  }),
  // 实体用「轻量 schema」：只要 name/type/evidence。
  // 加上 role/span 后 3B 的耗时翻倍且更容易失败，这两个字段本来也可以后补。
  entities: z.object({
    entities: z.array(
      z.object({
        name: z.string().min(1),
        type: ENTITY_DRAFT_SCHEMA.shape.type,
        evidence: z.string(),
      }),
    ),
  }),
  facts: z.object({
    numbers: FactDraftSchema.shape.numbers,
    timeline: FactDraftSchema.shape.timeline,
  }),
  relations: z.object({
    causal_links: FactDraftSchema.shape.causal_links,
    disputes: FactDraftSchema.shape.disputes,
  }),
};

const EXTRACT_PROPERTIES = EXTRACT_FACTS_JSON_SCHEMA.properties as unknown as Record<
  string,
  unknown
>;

const ENTITY_LIGHT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    entities: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string", maxLength: 40 },
          type: { type: "string", enum: ["person", "organization", "place", "group", "other"] },
          evidence: { type: "string", maxLength: 120 },
        },
        required: ["name", "type", "evidence"],
      },
    },
  },
  required: ["entities"],
};

function partJsonSchema(keys: string[]): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(keys.map((key) => [key, EXTRACT_PROPERTIES[key]])),
    required: keys,
  };
}

/**
 * 编辑部署名不是新闻人物。
 * 新闻正文末尾常有「统筹：姚玉洁 编辑：丁汀 来源：…」，小模型会把这些人名当成实体，
 * 生成时又会把他们写成故事角色（甚至出现「统筹】姚玉洁补充道」这种乱码）。
 * 这里按 evidence 里的署名标记直接剔除。
 */
const CREDIT_MARKER = /(统筹|责编|责任编辑|编辑|记者|采写|来源|审核|校对|摄影|美编|制图|监制|作者)\s*[:：]/;

function stripCreditEntities(draft: FactDraft): { draft: FactDraft; removed: string[] } {
  const removed: string[] = [];
  const entities = draft.entities.filter((entity) => {
    if (CREDIT_MARKER.test(entity.evidence) || CREDIT_MARKER.test(entity.role)) {
      removed.push(entity.name);
      return false;
    }
    return true;
  });
  return { draft: { ...draft, entities }, removed };
}

/** 剥掉 value 末尾与 unit 重复的单位。 */
function normalizeNumberUnits(items: FactDraft["numbers"]): FactDraft["numbers"] {
  return items.map((item) => {
    const unit = (item.unit ?? "").trim();
    let value = (item.value ?? "").trim();
    if (unit && value.length > unit.length && value.endsWith(unit)) {
      value = value.slice(0, -unit.length).trim();
    }
    return { ...item, value: value || item.value, unit };
  });
}

/** 分字段抽取：每步只填 1–2 个字段，单步失败只丢那部分，不影响其他字段。 */
async function extractDraftSplit(input: {
  article: Article;
  spanText?: string;
}): Promise<{
  draft: FactDraft;
  warnings: string[];
  attempts: number;
  provider: string;
  model: string;
}> {
  const warnings: string[] = [];
  const collected: Record<string, unknown> = {};
  let attempts = 0;
  let provider = "";
  let model = "";

  const runPart = async <T>(
    part: SplitExtractionPart,
    schema: OutputSchema<T>,
    options: { jsonSchema?: Record<string, unknown>; maxTokens?: number } = {},
  ): Promise<Partial<T> | null> => {
    try {
      const result = await completeJson<T>({
        schemaName: `Extract_${part}`,
        schema,
        jsonSchema: options.jsonSchema ?? partJsonSchema(SPLIT_FIELD_KEYS[part]),
        systemPrompt: buildSplitExtractionSystemPrompt(part),
        userPrompt: buildSplitExtractionUserPrompt({
          part,
          title: input.article.title,
          content: input.article.content,
          // 分字段模式下不传 span 编号片段：实测编号会让 3B 把注意力放到「选片段」上，
          // 反而抽不出实体。span 本来就只是提示，这里直接给干净正文。
        }),
        temperature: 0.1,
        // 每步输出都短，700 token 足够；超过就是在复读
        maxTokens: options.maxTokens ?? 700,
      });
      attempts += result.attempts;
      provider = result.provider;
      model = result.model;
      return result.data;
    } catch (error) {
      warnings.push(
        `【分字段抽取】${part} 这一步没有通过校验，对应字段留空：${(error as Error).message.slice(0, 80)}`,
      );
      console.log(`[news2fable] 分字段抽取 ${part} 失败：${(error as Error).message.slice(0, 120)}`);
      return null;
    }
  };

  const overview = await runPart("overview", SPLIT_ZOD_SCHEMAS.overview);
  if (overview) Object.assign(collected, overview);
  const entities = await runPart("entities", SPLIT_ZOD_SCHEMAS.entities, {
    jsonSchema: ENTITY_LIGHT_JSON_SCHEMA,
    maxTokens: 500,
  });
  if (entities?.entities) {
    // 轻量 schema 没有 role/span，这里补空串，后续 FactDraft 结构才完整
    collected.entities = entities.entities.map((item) => ({ ...item, role: "", span: "" }));
  }
  const facts = await runPart("facts", SPLIT_ZOD_SCHEMAS.facts);
  if (facts) Object.assign(collected, facts);
  const relations = await runPart("relations", SPLIT_ZOD_SCHEMAS.relations);
  if (relations) Object.assign(collected, relations);

  const firstParagraph = input.article.content.split(/\n+/).find((line) => line.trim()) ?? "";
  const draft: FactDraft = {
    headline: (collected.headline as string) || input.article.title,
    core_event: (collected.core_event as string) || firstParagraph.slice(0, 200),
    entities: (collected.entities as FactDraft["entities"]) ?? [],
    // 小模型常把单位同时写进 value 和 unit（value="16.4%" + unit="%" → "16.4%%"），
    // 这里把 value 末尾重复的单位剥掉，否则界面和数字匹配都会被这个重复单位带偏。
    numbers: normalizeNumberUnits((collected.numbers as FactDraft["numbers"]) ?? []),
    timeline: (collected.timeline as FactDraft["timeline"]) ?? [],
    causal_links: (collected.causal_links as FactDraft["causal_links"]) ?? [],
    disputes: (collected.disputes as FactDraft["disputes"]) ?? [],
    uncertain: (collected.uncertain as FactDraft["uncertain"]) ?? [],
  };

  return { draft, warnings, attempts, provider, model };
}

/**
 * 抽取彻底失败时的降级产物：只有 headline + core_event，没有任何可核对的事实。
 * 宁可给一个「能看完流程但质量很低」的结果，也不要 422 让用户什么也看不到。
 */
function fallbackFacts(article: Article): ExtractedFacts {
  const firstParagraph = article.content.split(/\n+/).find((line) => line.trim()) ?? "";
  return ExtractedFactsSchema.parse({
    headline: article.title,
    core_event: firstParagraph.slice(0, 200),
    entities: [],
    timeline: [],
    numbers: [],
    causal_links: [],
    disputes: [],
    uncertain: [],
  });
}

export async function extractFacts(article: Article): Promise<ExtractionResult> {
  const started = Date.now();
  const maxRounds = Math.min(appConfig.extract.maxRounds, MAX_EXTRACT_ROUNDS);
  const warnings: string[] = [];

  // span 先行模式：切片段。片段太少（正文很短）或编号盖不全正文（正文过长）时退回普通模式，
  // 否则模型会看不到被截断的那部分原文，反而漏抽事实。
  const spans: ArticleSpan[] = appConfig.extract.spanMode
    ? buildArticleSpans(article.content)
    : [];
  const spanCoverage =
    article.content.length > 0
      ? spans.reduce((sum, span) => sum + span.text.length, 0) / article.content.length
      : 0;
  const useSpans = spans.length >= 3 && spanCoverage >= 0.9;
  const spanText = useSpans ? renderSpans(spans) : undefined;
  const spanIds = new Set(spans.map((span) => span.id.toUpperCase()));
  if (appConfig.extract.spanMode && !useSpans) {
    warnings.push(
      spans.length < 3
        ? "正文太短，未启用 span 先行模式，已按整篇正文抽取。"
        : "正文过长，编号片段无法覆盖全文，已退回整篇正文抽取（避免后半段漏抽）。",
    );
  }

  /** 保留「定位率最高」的一轮，而不是最后一轮：重抽有可能越抽越差 */
  let best: {
    facts: ExtractedFacts;
    unverified: string[];
    coverage: number;
    spanFilled: number;
    spanInvalid: number;
    spanTotal: number;
  } | null = null;
  let attemptsTotal = 0;
  let rounds = 0;
  let provider = "";
  let model = "";
  let previousRaw = "";
  let lastUnverified: string[] = [];

  // 本地模型走「分字段抽取」：一次只填 1–2 个字段，3B 才做得对。
  // 分字段已经拆成 3 次调用，再叠重抽会变成 6 次，所以只跑 1 轮。
  const useSplit = (() => {
    try {
      return resolveProvider() === "local";
    } catch {
      return false;
    }
  })();
  const roundsToRun = useSplit ? 1 : maxRounds;

  for (let round = 1; round <= roundsToRun; round += 1) {
    rounds = round;

    let result: { data: FactDraft; attempts: number; provider: string; model: string; raw: string };
    try {
      if (useSplit) {
        const split = await extractDraftSplit({ article, spanText });
        warnings.push(...split.warnings);
        result = {
          data: split.draft,
          attempts: split.attempts,
          provider: split.provider,
          model: split.model,
          raw: "",
        };
      } else {
        result = await completeJson<FactDraft>({
          schemaName: "FactDraft",
          schema: FactDraftSchema,
          jsonSchema: EXTRACT_FACTS_JSON_SCHEMA,
          systemPrompt: buildFactExtractionSystemPrompt({ spanMode: useSpans }),
          userPrompt:
            round === 1
              ? buildFactExtractionUserPrompt({
                  title: article.title,
                  content: article.content,
                  spanText,
                })
              : buildFactExtractionRetryPrompt({
                  title: article.title,
                  content: article.content,
                  unverified: lastUnverified,
                  previous: previousRaw,
                  spanText,
                }),
          // 抽取要稳定，不要创意
          temperature: 0.1,
          // 事实清单是短 JSON；封顶 1500 token，防止小模型复读把一次抽取拖到几分钟
          maxTokens: 1500,
          validate: validateDraft,
        });
      }
    } catch (error) {
      // completeJson 内部已经重试过一次；这里再失败就不再耗时间，直接走降级。
      console.log(
        `[news2fable] 第 ${round} 轮抽取未通过校验：${(error as Error).message.slice(0, 160)}`,
      );
      break;
    }

    attemptsTotal += result.attempts;
    provider = result.provider;
    model = result.model;
    previousRaw = result.raw.slice(0, 2500);

    const cleaned = stripCreditEntities(result.data);
    if (cleaned.removed.length > 0) {
      warnings.push(`已剔除 ${cleaned.removed.length} 个编辑部署名（${cleaned.removed.join("、")}），它们不是新闻人物。`);
    }

    const verified = verifyDraft(cleaned.draft, article.content, { spans });
    const coverage = verified.facts.grounding.coverage;
    lastUnverified = verified.unverifiedEvidence;

    const spanItems = collectEvidence(cleaned.draft);
    // 只统计「真的填了有效编号」的条目：小模型常把原文塞进 span 或编出 S12 这类不存在的编号
    const spanFilled = spanItems.filter((item) => spanIds.has(item.span.trim().toUpperCase())).length;
    const spanInvalid = spanItems.filter((item) => {
      const value = item.span.trim().toUpperCase();
      return value.length > 0 && !spanIds.has(value);
    }).length;

    const better =
      !best ||
      coverage > best.coverage ||
      (coverage === best.coverage && lastUnverified.length < best.unverified.length);
    if (better) {
      best = {
        facts: verified.facts,
        unverified: lastUnverified,
        coverage,
        spanFilled,
        spanInvalid,
        spanTotal: spanItems.length,
      };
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
    // 降级路径：模型两轮都没给出合规结构。用文章本身拼一个最小事实集，
    // 并在告警里说清楚「为什么质量低、该怎么办」，不要让整个请求 422。
    const degraded = fallbackFacts(article);
    warnings.push(
      "【抽取降级】模型两次都没能给出合规的事实结构（小模型遇到数字密集的文章时常见：把数字当实体、evidence 只写一个数字）。已用文章摘要代替，生成阶段将没有可核对的事实，建议换更大的 GGUF、改用 OpenAI 兼容接口，或粘贴一段短一些的新闻。",
    );
    return {
      facts: degraded,
      meta: {
        rounds,
        attempts: attemptsTotal,
        provider,
        model,
        duration_ms: Date.now() - started,
        warnings,
      },
    };
  }

  const facts = best.facts;
  const accept = appConfig.extract.acceptCoverage;
  if (facts.grounding.total === 0) {
    warnings.push("抽取结果里没有任何可回原文核对的事实，建议换一段新闻正文重试。");
  } else if (best.coverage < accept) {
    const unverifiedCount = facts.grounding.total - facts.grounding.verified;
    warnings.push(
      `【部分事实未通过验证】${maxRounds} 轮抽取后证据定位率仍只有 ${Math.round(
        best.coverage * 100,
      )}%（目标 ${Math.round(accept * 100)}%）。已保留定位率最高的一轮：${unverifiedCount} 条未定位事实会标黄，并在生成阶段被排除。`,
    );
  }
  // 分字段模式刻意不传 span 编号（会把 3B 带偏），所以不报「没遵守 span 先行」
  if (!useSplit && useSpans && best.spanTotal > 0 && best.spanFilled * 2 < best.spanTotal) {
    warnings.push(
      `模型没有完全遵守 span 先行：${best.spanFilled}/${best.spanTotal} 条事实标注了有效片段编号${
        best.spanInvalid > 0 ? `（另有 ${best.spanInvalid} 条编号不存在，已忽略）` : ""
      }，其余靠 evidence 全文对齐。`,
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
