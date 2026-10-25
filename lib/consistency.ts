import type { FidelityPolicy } from "@/lib/fidelity";
import {
  coverageRatio,
  normalizeForMatch,
  numberForms,
  phraseUsage,
  pickKeyPhrases,
  toleranceForFidelity,
} from "@/lib/grounding";
import type {
  CheckStatus,
  FactCheckItem,
  FactCheckReport,
  ExtractedFacts,
  GenerationMode,
  JudgeResult,
  StoryStructure,
} from "@/lib/types";

/**
 * 难点 2 + 4 的验收环节：生成之后，把「抽取的事实」和「最终故事」做一次机械对照。
 *
 * 这里是确定性检查，不依赖模型，因此每次生成都会跑、结果可复现：
 *   数字是否保留 / 实体是否出场 / 时间线事件是否被覆盖 / 因果是否留下痕迹 /
 *   争议是否被单边化 / 是否有新闻腔 / full_story 是否只是结构拼接。
 *
 * 相比早期版本，这一版做了三件事（对应 ConStory-Checker 一类工作的思路）：
 *   1. 每条检查都给出「哪一条事实没过、差多少」，而不是只给一个总分；
 *   2. 数字允许中文写法（「20 个」↔「二十把椅子」），但逐字策略下必须出现阿拉伯数字；
 *   3. 只把通过原文定位（verified）的事实当成硬性要求 —— 抽取阶段就不可信的事实
 *      不应该在生成阶段反过来判故事不合格。
 */

/* ------------------------------------------------------------------ *
 * 常量与工具
 * ------------------------------------------------------------------ */

/** 新闻腔词表：命中即说明故事还停留在「新闻摘要换皮」。 */
const BANNED_PHRASES = [
  "据悉",
  "记者",
  "报道称",
  "据了解",
  "采访",
  "新闻稿",
  "编者按",
  "通讯员",
  "截至发稿",
  "新闻发布会",
];

/** 比单词更隐蔽的新闻腔：转述口吻、时间套语、条列式总结。 */
const NEWS_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "新闻时间套语", pattern: /(近日|日前|昨日电)/ },
  { label: "转述口吻", pattern: /(据[\u4e00-\u9fa5]{1,8}(报道|消息|介绍)|相关负责人(表示|介绍|称)|有关部门(表示|介绍|称))/ },
  { label: "条列式总结", pattern: /([①②③④⑤]|首先[，,][\s\S]{0,120}其次)/ },
  { label: "公文腔", pattern: /(高度重视|作出指示|贯彻落实|专项部署|进一步加强)/ },
];

/** 因果连接词：两边事实都在、但没有这类词，说明「因果链」没写出来。 */
const CAUSAL_CONNECTORS = ["因为", "所以", "因此", "于是", "导致", "结果", "为了", "才", "使得", "促成"];

const WEIGHTS: Record<string, number> = {
  numbers: 3,
  entities: 2,
  events: 3,
  // 因果靠字符串匹配只能看到「痕迹」，权重压低，真正的因果判断交给可选的模型判官
  causal: 1,
  disputes: 1,
  tone: 1,
  structure: 1,
  phrases: 2,
  grounding: 2,
};

/** 这些是「事实骨架」，任何一项 fail 都不该被文风分掩盖。 */
const HARD_CHECKS = new Set(["numbers", "entities", "events", "phrases"]);

function statusFromRatio(ratio: number, threshold: number): CheckStatus {
  if (ratio >= threshold) return "pass";
  if (ratio >= threshold * 0.6) return "warn";
  return "fail";
}

function ratioScore(status: CheckStatus): number {
  if (status === "pass") return 1;
  if (status === "warn") return 0.55;
  return 0;
}

function eventThreshold(policy: FidelityPolicy): number {
  if (policy.band === "high") return 0.5;
  if (policy.band === "medium") return 0.42;
  return 0.3;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function paragraphsOf(text: string): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 实体名在故事里可能以简称出现（「市图书馆」→「图书馆」、「约瑟夫·拜登」→「拜登」）。
 * 只放宽到 3 字以上的片段，避免「大学」「公司」这类泛称造成假阳性。
 */
function nameVariants(name: string, type: string): string[] {
  const norm = normalizeForMatch(name);
  const out = new Set<string>();
  if (!norm) return [];
  out.add(norm);
  if (norm.length >= 4) {
    out.add(norm.slice(-3));
    if (norm.length - 1 >= 3) out.add(norm.slice(1));
  }
  if (type === "person" && norm.length >= 4) out.add(norm.slice(-2));
  return [...out].filter((item) => item.length >= 2);
}

/**
 * 事件里的中文数字锚点（「延长开放两小时」↔「久了两个小时」）。
 * 「一」「十」在中文里几乎无处不在，单独出现不足以作为锚点，直接忽略；
 * 其余单字数字（两/三/百…）配合后面的覆盖率门槛使用，误差可控。
 */
function chineseNumeralAnchors(event: string): string[] {
  const out: string[] = [];
  for (const token of event.match(/[一二三四五六七八九十百千万两]+/g) ?? []) {
    if (token.length >= 2) {
      out.push(token);
      continue;
    }
    if (token === "一" || token === "十") continue;
    out.push(token);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 主检查
 * ------------------------------------------------------------------ */

export function checkConsistency(input: {
  facts: ExtractedFacts;
  structure: Pick<StoryStructure, "beginning" | "conflict" | "resolution" | "moral" | "character_mapping">;
  fullStory: string;
  policy: FidelityPolicy;
  mode: GenerationMode;
}): FactCheckReport {
  const { facts, structure, policy, mode } = input;
  const fullStory = input.fullStory.trim();
  const storyNorm = normalizeForMatch(fullStory);
  const paragraphs = paragraphsOf(fullStory);
  const paragraphNorms = paragraphs.map((paragraph) => normalizeForMatch(paragraph));
  const checks: FactCheckItem[] = [];

  /** 未通过原文定位的事实不计入硬性要求，但要在 detail 里说明，避免用户以为检查漏了。 */
  const skipNote = (skipped: number, label: string) =>
    skipped > 0 ? `；另有 ${skipped} 条${label}未通过原文定位，未计入` : "";

  /* 1. 数字：逐字策略必须出现阿拉伯数字；解释/意象策略允许中文写法与映射回指 */
  const trustedNumbers = facts.numbers.filter((item) => item.verified);
  const numberMissing: string[] = [];
  for (const item of trustedNumbers) {
    const label = `${item.value}${item.unit}`.trim();
    const forms = numberForms(item.value, item.unit);
    const primary = normalizeForMatch(item.value);
    const strictHit = primary.length > 0 && storyNorm.includes(primary);
    const anyHit = strictHit || forms.some((form) => form && storyNorm.includes(form));

    // 低保真允许把数字变成意象：映射理由里提到该数字也算可回指
    const mapped = structure.character_mapping.some((mapping) => {
      const hay = normalizeForMatch(`${mapping.description}${mapping.interest}${mapping.fable_role}`);
      return forms.some((form) => form && hay.includes(form));
    });

    const hit = policy.numberPolicy === "verbatim" ? strictHit : anyHit || mapped;
    if (!hit) {
      numberMissing.push(
        policy.numberPolicy === "verbatim" ? `${label}（须逐字出现）` : `${label}（可写中文，但不能省）`,
      );
    }
  }
  const numberRatio =
    trustedNumbers.length === 0 ? 1 : 1 - numberMissing.length / trustedNumbers.length;
  const numberThreshold =
    policy.numberPolicy === "verbatim" ? 1 : policy.numberPolicy === "explained" ? 0.6 : 0.34;
  checks.push({
    id: "numbers",
    label: "数字保真",
    status:
      trustedNumbers.length === 0 ? "pass" : statusFromRatio(numberRatio, numberThreshold),
    detail:
      trustedNumbers.length === 0
        ? facts.numbers.length > 0
          ? "原文数字均未通过定位，本次不作为硬性要求"
          : "原文没有可核查数字"
        : `${trustedNumbers.length - numberMissing.length}/${trustedNumbers.length} 个关键数字在故事中可找到（策略要求 ${percent(numberThreshold)}）${skipNote(facts.numbers.length - trustedNumbers.length, "数字")}`,
    ratio: numberRatio,
    missing: numberMissing,
  });

  /* 2. 实体：要么真名出现，要么映射出的角色名在正文里真的演了戏 */
  const trustedEntities = facts.entities.filter((item) => item.verified);
  const entityMissing: string[] = [];
  for (const entity of trustedEntities) {
    const variants = nameVariants(entity.name, entity.type);
    const direct = variants.some((name) => storyNorm.includes(name));
    const mapping = structure.character_mapping.find((item) => {
      const real = normalizeForMatch(item.real_entity);
      return real.length > 0 && variants.some((name) => real.includes(name) || name.includes(real));
    });
    const roleShown = mapping ? storyNorm.includes(normalizeForMatch(mapping.fable_role)) : false;

    if (direct || roleShown) continue;
    entityMissing.push(
      mapping
        ? `${entity.name}（已映射为「${mapping.fable_role}」，但正文没让这个角色出场）`
        : `${entity.name}（没有映射，也没有在正文出现）`,
    );
  }
  const entityRatio =
    trustedEntities.length === 0 ? 1 : 1 - entityMissing.length / trustedEntities.length;
  checks.push({
    id: "entities",
    label: "实体出场",
    status:
      trustedEntities.length === 0
        ? "pass"
        : statusFromRatio(entityRatio, policy.minMappingCoverage),
    detail: `${trustedEntities.length - entityMissing.length}/${trustedEntities.length} 个关键实体在故事中出场（要求 ${percent(policy.minMappingCoverage)}）${skipNote(facts.entities.length - trustedEntities.length, "实体")}`,
    ratio: entityRatio,
    missing: entityMissing,
  });

  /* 3. 时间线事件：覆盖率 + 数字/实体锚点；时间点单独核查 */
  const threshold = eventThreshold(policy);
  const trustedTimeline = facts.timeline.filter((item) => item.verified);
  const uncovered: string[] = [];
  const timeMissing: string[] = [];
  for (const item of trustedTimeline) {
    const eventNorm = normalizeForMatch(item.event);
    const ratio = coverageRatio(storyNorm, eventNorm);

    // 纯字符串比对会误杀「换了说法的同一事件」。只要事件里的数字或实体名在故事里出现，
    // 就把门槛放宽到 45%，避免把正常改写判成漏写。
    // 数字锚点同时认阿拉伯数字和中文数字（「两小时」↔「2 小时」），
    // 否则「延长开放两小时」写成「久了两个小时」会被误判成漏写。
    const anchors = [
      ...(item.event.match(/\d+(?:\.\d+)?%?/g) ?? []),
      ...chineseNumeralAnchors(item.event),
      ...facts.entities
        .filter((entity) => item.event.includes(entity.name))
        .map((entity) => entity.name),
    ];
    const anchored = anchors.some((token) => storyNorm.includes(normalizeForMatch(token)));
    const covered = ratio >= threshold || (anchored && ratio >= threshold * 0.45);

    if (!covered) {
      uncovered.push(`${item.event}（当前覆盖 ${percent(ratio)}，要求 ${percent(threshold)}）`);
    }

    const time = item.time.trim();
    if (time && !storyNorm.includes(normalizeForMatch(time))) {
      timeMissing.push(`${time}（事件：${item.event.slice(0, 20)}）`);
    }
  }
  const eventRatio =
    trustedTimeline.length === 0 ? 1 : 1 - uncovered.length / trustedTimeline.length;
  const timeNote = timeMissing.length > 0 ? `；${timeMissing.length} 个时间点没写进故事` : "";
  checks.push({
    id: "events",
    label: "事件覆盖",
    status:
      trustedTimeline.length === 0 ? "pass" : statusFromRatio(eventRatio, policy.minEventCoverage),
    detail:
      trustedTimeline.length === 0
        ? facts.timeline.length > 0
          ? "时间线均未通过定位，本次不作为硬性要求"
          : "原文没有明确时间线"
        : `${trustedTimeline.length - uncovered.length}/${trustedTimeline.length} 个事件被写进故事（要求 ${percent(policy.minEventCoverage)}）${timeNote}${skipNote(facts.timeline.length - trustedTimeline.length, "事件")}`,
    ratio: eventRatio,
    missing: uncovered,
  });

  /* 4. 因果：两边都要有痕迹，且最好落在同一段里 —— 否则只是「都提到了」，因果链没写出来 */
  const trustedCausal = facts.causal_links.filter((item) => item.verified);
  const brokenCausal: string[] = [];
  const halfCausal: string[] = [];
  let causalCredit = 0;
  for (const link of trustedCausal) {
    const causeNorm = normalizeForMatch(link.cause);
    const effectNorm = normalizeForMatch(link.effect);
    const causeRatio = coverageRatio(storyNorm, causeNorm);
    const effectRatio = coverageRatio(storyNorm, effectNorm);

    let credit = 0;
    if (causeRatio >= 0.35 && effectRatio >= 0.28) credit = 1;
    else if (
      (causeRatio >= 0.3 && effectRatio >= 0.15) ||
      (effectRatio >= 0.3 && causeRatio >= 0.15)
    )
      credit = 0.5;

    if (credit > 0) {
      // 因果痕迹：因与果出现在同一段，或同一段里出现因果连接词
      const together = paragraphNorms.some(
        (paragraph) =>
          coverageRatio(paragraph, causeNorm) >= 0.5 &&
          coverageRatio(paragraph, effectNorm) >= 0.5,
      );
      const linked =
        together || paragraphNorms.some((paragraph) =>
          CAUSAL_CONNECTORS.some((word) => paragraph.includes(word)),
        );
      if (!linked) credit = Math.min(credit, 0.6);
      if (credit < 1) halfCausal.push(`${link.cause} → ${link.effect}`);
      causalCredit += credit;
    } else {
      brokenCausal.push(`${link.cause} → ${link.effect}`);
    }
  }
  const causalRatio = trustedCausal.length === 0 ? 1 : causalCredit / trustedCausal.length;
  checks.push({
    id: "causal",
    label: "因果保留",
    status:
      trustedCausal.length === 0 ? "pass" : statusFromRatio(causalRatio, 0.5),
    detail:
      trustedCausal.length === 0
        ? facts.causal_links.length > 0
          ? "因果链均未通过定位，本次不作为硬性要求"
          : "原文没有明确因果"
        : `${Math.round(causalCredit * 10) / 10}/${trustedCausal.length} 条因果链保留（只有一方痕迹记 0.5，两方都在但没连起来最多记 0.6）${skipNote(facts.causal_links.length - trustedCausal.length, "因果")}`,
    ratio: causalRatio,
    missing: [...brokenCausal, ...halfCausal.map((item) => `${item}（因果没连起来）`)],
  });

  /* 5. 争议：只写一方立场 = 失真。逐条立场判断，能指出被漏掉的是哪一方 */
  const trustedDisputes = facts.disputes.filter((item) => item.verified);
  const silentDisputes: string[] = [];
  const oneSided: string[] = [];
  let disputeCredit = 0;
  for (const dispute of trustedDisputes) {
    const topicRatio = coverageRatio(storyNorm, normalizeForMatch(dispute.topic));
    const positionRatios = dispute.positions.map((text) => ({
      text,
      ratio: coverageRatio(storyNorm, normalizeForMatch(text)),
    }));
    const coveredPositions = positionRatios.filter((item) => item.ratio >= 0.2);

    if (coveredPositions.length === 0 && topicRatio < 0.25) {
      silentDisputes.push(dispute.topic);
      continue;
    }
    if (dispute.positions.length >= 2 && coveredPositions.length === 1) {
      const missingSide = positionRatios.find((item) => item.ratio < 0.2);
      oneSided.push(
        `${dispute.topic}（只写了「${coveredPositions[0].text.slice(0, 20)}」，缺「${missingSide?.text.slice(0, 20) ?? "另一方"}」）`,
      );
      disputeCredit += 0.5;
      continue;
    }
    disputeCredit += 1;
  }
  const disputeRatio = trustedDisputes.length === 0 ? 1 : disputeCredit / trustedDisputes.length;
  checks.push({
    id: "disputes",
    label: "争议呈现",
    status: trustedDisputes.length === 0 ? "pass" : statusFromRatio(disputeRatio, 0.5),
    detail:
      trustedDisputes.length === 0
        ? facts.disputes.length > 0
          ? "争议点均未通过定位，本次不作为硬性要求"
          : "原文未呈现争议"
        : `${trustedDisputes.length - silentDisputes.length}/${trustedDisputes.length} 个争议点出现，其中 ${oneSided.length} 个被单边化${skipNote(facts.disputes.length - trustedDisputes.length, "争议")}`,
    ratio: disputeRatio,
    missing: [...silentDisputes, ...oneSided],
  });

  /* 6. 文风：新闻腔是「新闻摘要套壳」的典型特征 */
  const toneHits: { label: string; text: string }[] = [];
  for (const phrase of BANNED_PHRASES) {
    if (fullStory.includes(phrase)) toneHits.push({ label: "新闻用语", text: phrase });
  }
  for (const { label, pattern } of NEWS_PATTERNS) {
    const matched = fullStory.match(pattern);
    if (matched) toneHits.push({ label, text: matched[0] });
  }
  const opening = paragraphs[0]?.slice(0, 24) ?? "";
  const openingIsDuplicate = toneHits.some((hit) => opening.includes(hit.text));
  if (!openingIsDuplicate && /^(近日|日前|据报道|据新华社|本报讯|截至)/.test(opening)) {
    toneHits.push({ label: "新闻式开头", text: opening });
  }
  const hits = toneHits.map((hit) =>
    hit.label === "新闻用语" ? hit.text : `${hit.label}「${hit.text.slice(0, 12)}」`,
  );
  const allowedHits = mode === "humor_daily" ? 2 : 1;
  checks.push({
    id: "tone",
    label: "去新闻腔",
    status: hits.length === 0 ? "pass" : hits.length <= allowedHits ? "warn" : "fail",
    detail:
      hits.length === 0
        ? "没有检测到新闻腔用语"
        : `出现 ${hits.length} 处新闻腔${mode === "humor_daily" ? "（幽默日报可少量戏仿，上限 2 处）" : ""}`,
    ratio: hits.length === 0 ? 1 : hits.length <= allowedHits ? 0.55 : 0,
    missing: hits,
  });

  /* 7. 结构：full_story 必须是独立成篇，而不是三段拼接 */
  const partsLength =
    structure.beginning.length + structure.conflict.length + structure.resolution.length;
  const lengthRatio = partsLength === 0 ? 1 : fullStory.length / partsLength;
  const stitched =
    partsLength > 0 &&
    lengthRatio < 1.08 &&
    [structure.beginning, structure.conflict, structure.resolution].every((part) =>
      fullStory.includes(part.trim().slice(0, Math.min(24, part.trim().length))),
    );
  const tooFewParagraphs = paragraphs.length > 0 && paragraphs.length < 3;
  const structureStatus: CheckStatus = stitched
    ? "warn"
    : tooFewParagraphs || lengthRatio < 0.55
      ? "fail"
      : "pass";
  checks.push({
    id: "structure",
    label: "成篇连贯",
    status: structureStatus,
    detail: stitched
      ? "full_story 与结构段落几乎等长且逐段包含，疑似直接拼接"
      : tooFewParagraphs
        ? `只有 ${paragraphs.length} 段，读起来像摘要而不是故事（建议 5–8 段）`
        : `full_story 长度为结构段落的 ${Math.round(lengthRatio * 100)}%`,
    ratio: structureStatus === "pass" ? 1 : structureStatus === "warn" ? 0.55 : 0,
    missing: [],
  });

  /**
   * 8. 原文短语复用（span 先行的生成侧验收）。
   *
   * 高保真（fidelity ≥ 80）时，故事不能只是「意思对」，还要把原文的关键表述留下：
   * 这些短语都是 pickKeyPhrases 从已验证 evidence 里截出来的连续子串，
   * 所以要求「逐字出现」是合理的；容忍度按 fidelity 走，避免高保真被同义改写蒙混过去。
   */
  const keyPhrases = policy.fidelity >= 80 ? pickKeyPhrases(facts, 10) : [];
  if (keyPhrases.length > 0) {
    const tolerance = toleranceForFidelity(policy.fidelity);
    const phraseMissing: string[] = [];
    for (const phrase of keyPhrases) {
      const usage = phraseUsage(fullStory, phrase, tolerance);
      if (!usage.used) {
        phraseMissing.push(`${phrase}（最接近处 ${percent(usage.similarity)}）`);
      }
    }
    const phraseRatio = 1 - phraseMissing.length / keyPhrases.length;
    const phraseThreshold = policy.fidelity >= 90 ? 0.9 : 0.75;
    checks.push({
      id: "phrases",
      label: "原文短语复用",
      status: statusFromRatio(phraseRatio, phraseThreshold),
      detail: `${keyPhrases.length - phraseMissing.length}/${keyPhrases.length} 条原文关键短语被保留（保真度 ${policy.fidelity} 要求 ≥ ${percent(phraseThreshold)}，且必须是原话而不是同义改写）`,
      ratio: phraseRatio,
      missing: phraseMissing,
    });
  }

  /**
   * 9. 事实可信度：如果抽取到的事实全部没通过原文定位，后面的检查其实没有依据，
   * 必须显式说出来，否则「全部跳过」会算出一个虚高的分数。
   */
  const totalFactItems =
    facts.entities.length +
    facts.timeline.length +
    facts.numbers.length +
    facts.causal_links.length +
    facts.disputes.length;
  const trustedFactItems =
    trustedEntities.length +
    trustedTimeline.length +
    trustedNumbers.length +
    trustedCausal.length +
    trustedDisputes.length;
  if (totalFactItems > 0 && trustedFactItems === 0) {
    checks.push({
      id: "grounding",
      label: "事实可信度",
      status: "warn",
      detail:
        "抽取到的事实全部未通过原文定位，本次只能检查文风与结构，事实层面的结论不可信；建议重新抽取或换一段正文。",
      ratio: 0,
      missing: [],
    });
  }

  const totalWeight = checks.reduce((sum, item) => sum + (WEIGHTS[item.id] ?? 1), 0);
  const earned = checks.reduce(
    (sum, item) => sum + (WEIGHTS[item.id] ?? 1) * ratioScore(item.status),
    0,
  );
  const score = Math.round((earned / totalWeight) * 100);

  /* 事实骨架 fail 不能被文风/结构分救回来 —— 高保真下直接判不通过 */
  const hardFailed = checks.filter(
    (check) => HARD_CHECKS.has(check.id) && check.status === "fail",
  );
  const anyFailed = checks.some((check) => check.status === "fail");
  let level: CheckStatus =
    score >= policy.minCheckScore ? "pass" : score >= policy.minCheckScore - 15 ? "warn" : "fail";
  // 任何一项 fail（哪怕是文风）都不该被加权平均稀释成 pass
  if (anyFailed && level === "pass") level = "warn";
  if (hardFailed.length > 0 && policy.band === "high") level = "fail";

  return {
    score,
    level,
    checks,
    missing_numbers: numberMissing,
    missing_entities: entityMissing,
    uncovered_events: uncovered,
    banned_phrases: hits,
    judge: { used: false, verdict: "skipped", score: 0, issues: [] },
  };
}

/* ------------------------------------------------------------------ *
 * 重写反馈
 * ------------------------------------------------------------------ */

/**
 * 把核查结果翻译成「可以直接喂给模型的具体修改指令」。
 *
 * 旧版只把 check.detail 拼起来丢回去，模型看到的是「数字保真——2/5 个数字…」，
 * 依然不知道要补哪几个数字。这里逐条落到具体事实，并给出改写动作。
 */
export function collectRepairIssues(input: {
  report: FactCheckReport;
  facts: ExtractedFacts;
  policy: FidelityPolicy;
}): string[] {
  const { report, facts, policy } = input;
  const lines: string[] = [];

  const byId = (id: string) => report.checks.find((check) => check.id === id);

  const numbers = byId("numbers");
  if (numbers && numbers.status !== "pass") {
    for (const missing of numbers.missing.slice(0, 4)) {
      const label = missing.replace(/（.*）$/, "");
      const item = facts.numbers.find(
        (candidate) => `${candidate.value}${candidate.unit}`.trim() === label,
      );
      const meaning = item?.meaning ? `，它在原文里指「${item.meaning}」` : "";
      const how =
        policy.numberPolicy === "verbatim"
          ? `请把「${label}」原样写回故事，不能写成「很多」「不少」`
          : `请把「${label}」写回故事（可以写成中文数字，但不能省掉）`;
      lines.push(`缺失数字：${label}${meaning}。${how}。`);
    }
  }

  const entities = byId("entities");
  if (entities && entities.status !== "pass") {
    for (const missing of entities.missing.slice(0, 4)) {
      lines.push(
        `实体缺席：${missing}。请让它在正文里真的出现并做一件原文里写过的事（不要只在角色表里提一句）。`,
      );
    }
  }

  const events = byId("events");
  if (events && events.status !== "pass") {
    for (const missing of events.missing.slice(0, 4)) {
      lines.push(`事件漏写：${missing}。请把这件事写进冲突或结局段落，保留原来的先后顺序。`);
    }
  }

  const causal = byId("causal");
  if (causal && causal.status !== "pass") {
    for (const missing of causal.missing.slice(0, 3)) {
      lines.push(
        `因果断裂：${missing}。故事里要让人读得出前一件事导致了后一件事，可以用「于是」「结果」「因为…所以」把两句连起来。`,
      );
    }
  }

  const disputes = byId("disputes");
  if (disputes && disputes.status !== "pass") {
    for (const missing of disputes.missing.slice(0, 3)) {
      lines.push(`争议失真：${missing}。争议必须各方都出场，不能只写一方就下结论。`);
    }
  }

  const tone = byId("tone");
  if (tone && tone.status !== "pass" && tone.missing.length > 0) {
    lines.push(
      `新闻腔：删掉或改写这些词——${tone.missing.slice(0, 5).join("、")}；改成场景、动作或人物对话。`,
    );
  }

  const phrases = byId("phrases");
  if (phrases && phrases.status !== "pass" && phrases.missing.length > 0) {
    lines.push(
      `原文短语没保留：${phrases.missing
        .slice(0, 4)
        .map((item) => item.replace(/（.*）$/, ""))
        .join("；")}。这些是原文里的原话，请把它们原样嵌进正文（可以加前后文，但不能换说法）。`,
    );
  }

  const structure = byId("structure");
  if (structure && structure.status !== "pass") {
    lines.push(
      `结构问题：${structure.detail}。请用过渡句把开端、冲突、结局连成一篇连贯故事，不要逐段照抄骨架，段落保持在 5–8 段。`,
    );
  }

  if (lines.length === 0) {
    lines.push("上一版没有硬性事实错误，但整体读起来还不够像故事：请加强场景与动作，同时保持所有数字、事件与结局不变。");
  }

  // 保真度越高，越要强调「只换包装」
  if (policy.fidelity >= 80) {
    lines.push(
      "本次为高保真：人名、机构名、数字、因果方向一律不得改动，原文关键短语要逐字保留，只允许改写叙述方式。",
    );
  }

  return lines.slice(0, 9);
}

export function withJudge(report: FactCheckReport, judge: JudgeResult): FactCheckReport {
  return { ...report, judge };
}
