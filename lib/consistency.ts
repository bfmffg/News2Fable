import type { FidelityPolicy } from "@/lib/fidelity";
import { coverageRatio, normalizeForMatch } from "@/lib/grounding";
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
 *   数字是否保留 / 实体是否出场 / 时间线事件是否被覆盖 /
 *   因果是否保留 / 争议是否单边 / 是否有新闻腔 / full_story 是否只是结构拼接。
 *
 * 总分低于策略阈值时，generator 会自动带问题清单重写一次。
 */

const BANNED_PHRASES = ["据悉", "记者", "报道称", "据了解", "采访", "新闻稿", "编者按"];

const WEIGHTS: Record<string, number> = {
  numbers: 3,
  entities: 2,
  events: 3,
  // 因果靠字符串匹配只能看到「痕迹」，权重压低，真正的因果判断交给可选的模型判官
  causal: 1,
  disputes: 1,
  tone: 1,
  structure: 1,
};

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
  const checks: FactCheckItem[] = [];

  /* 1. 数字：高保真必须逐字出现，低保真允许意象化但要有线索 */
  const numberMissing: string[] = [];
  for (const item of facts.numbers) {
    const label = `${item.value}${item.unit}`.trim();
    const digits = normalizeForMatch(item.value).replace(/[^\d.]/g, "");
    const hit = digits ? storyNorm.includes(digits) : storyNorm.includes(normalizeForMatch(item.value));
    // 低保真允许把数字变成意象：只要映射理由里提到该数字也算可回指
    const mapped = structure.character_mapping.some((mapping) =>
      normalizeForMatch(`${mapping.description}${mapping.interest}`).includes(digits || normalizeForMatch(item.value)),
    );
    if (!hit && !mapped) numberMissing.push(label);
  }
  const numberRatio = facts.numbers.length === 0 ? 1 : 1 - numberMissing.length / facts.numbers.length;
  const numberThreshold =
    policy.numberPolicy === "verbatim" ? 1 : policy.numberPolicy === "explained" ? 0.6 : 0.34;
  checks.push({
    id: "numbers",
    label: "数字保真",
    status:
      facts.numbers.length === 0
        ? "pass"
        : statusFromRatio(numberRatio, numberThreshold),
    detail:
      facts.numbers.length === 0
        ? "原文没有可核查数字"
        : `${facts.numbers.length - numberMissing.length}/${facts.numbers.length} 个关键数字在故事中可找到（策略要求 ${percent(numberThreshold)}）`,
    ratio: numberRatio,
    missing: numberMissing,
  });

  /* 2. 实体：要么真名出现，要么映射出的角色名出现 */
  const entityMissing: string[] = [];
  for (const entity of facts.entities) {
    const nameNorm = normalizeForMatch(entity.name);
    const direct = nameNorm.length > 0 && storyNorm.includes(nameNorm);
    const mapped = structure.character_mapping.some((mapping) => {
      const sameEntity =
        normalizeForMatch(mapping.real_entity).includes(nameNorm) ||
        nameNorm.includes(normalizeForMatch(mapping.real_entity));
      const roleShown = storyNorm.includes(normalizeForMatch(mapping.fable_role));
      return sameEntity && roleShown;
    });
    if (!direct && !mapped) entityMissing.push(entity.name);
  }
  const entityRatio =
    facts.entities.length === 0 ? 1 : 1 - entityMissing.length / facts.entities.length;
  checks.push({
    id: "entities",
    label: "实体出场",
    status: statusFromRatio(entityRatio, policy.minMappingCoverage),
    detail: `${facts.entities.length - entityMissing.length}/${facts.entities.length} 个关键实体在故事中出场（要求 ${percent(policy.minMappingCoverage)}）`,
    ratio: entityRatio,
    missing: entityMissing,
  });

  /* 3. 时间线事件：用 bigram 覆盖率判断是否真的写进去了 */
  const threshold = eventThreshold(policy);
  const uncovered: string[] = [];
  for (const item of facts.timeline) {
    const ratio = coverageRatio(storyNorm, normalizeForMatch(item.event));
    // 纯字符串比对会误杀「换了说法的同一事件」。只要事件里的数字或实体名在故事里出现，
    // 就把门槛放宽到 45%，避免把正常改写判成漏写。
    const anchors = [
      ...(item.event.match(/\d+(?:\.\d+)?%?/g) ?? []),
      ...facts.entities
        .filter((entity) => item.event.includes(entity.name))
        .map((entity) => entity.name),
    ];
    const anchored = anchors.some((token) => storyNorm.includes(normalizeForMatch(token)));
    if (ratio < threshold && !(anchored && ratio >= threshold * 0.45)) {
      uncovered.push(item.event);
    }
  }
  const eventRatio =
    facts.timeline.length === 0 ? 1 : 1 - uncovered.length / facts.timeline.length;
  checks.push({
    id: "events",
    label: "事件覆盖",
    status:
      facts.timeline.length === 0 ? "pass" : statusFromRatio(eventRatio, policy.minEventCoverage),
    detail:
      facts.timeline.length === 0
        ? "原文没有明确时间线"
        : `${facts.timeline.length - uncovered.length}/${facts.timeline.length} 个事件被写进故事（要求 ${percent(policy.minEventCoverage)}）`,
    ratio: eventRatio,
    missing: uncovered,
  });

  /* 4. 因果：cause 与 effect 都要有痕迹；只有一方有痕迹算半条 */
  const brokenCausal: string[] = [];
  let causalCredit = 0;
  for (const link of facts.causal_links) {
    const causeRatio = coverageRatio(storyNorm, normalizeForMatch(link.cause));
    const effectRatio = coverageRatio(storyNorm, normalizeForMatch(link.effect));
    if (causeRatio >= 0.35 && effectRatio >= 0.28) {
      causalCredit += 1;
    } else if (
      (causeRatio >= 0.3 && effectRatio >= 0.15) ||
      (effectRatio >= 0.3 && causeRatio >= 0.15)
    ) {
      causalCredit += 0.5;
    } else {
      brokenCausal.push(`${link.cause} → ${link.effect}`);
    }
  }
  const causalRatio =
    facts.causal_links.length === 0 ? 1 : causalCredit / facts.causal_links.length;
  checks.push({
    id: "causal",
    label: "因果保留",
    status:
      facts.causal_links.length === 0 ? "pass" : statusFromRatio(causalRatio, 0.5),
    detail:
      facts.causal_links.length === 0
        ? "原文没有明确因果"
        : `${Math.round(causalCredit * 10) / 10}/${facts.causal_links.length} 条因果链保留（只有一方痕迹记 0.5）`,
    ratio: causalRatio,
    missing: brokenCausal,
  });

  /* 5. 争议：只写一方立场 = 失真。用 topic 与各方说法里最像的那条来判断 */
  const silentDisputes: string[] = [];
  for (const dispute of facts.disputes) {
    const candidates = [dispute.topic, ...dispute.positions];
    const best = Math.max(
      ...candidates.map((text) => coverageRatio(storyNorm, normalizeForMatch(text))),
    );
    if (best < 0.2) silentDisputes.push(dispute.topic);
  }
  const disputeRatio =
    facts.disputes.length === 0 ? 1 : 1 - silentDisputes.length / facts.disputes.length;
  checks.push({
    id: "disputes",
    label: "争议呈现",
    status: facts.disputes.length === 0 ? "pass" : statusFromRatio(disputeRatio, 0.5),
    detail:
      facts.disputes.length === 0
        ? "原文未呈现争议"
        : `${facts.disputes.length - silentDisputes.length}/${facts.disputes.length} 个争议点在故事中出现`,
    ratio: disputeRatio,
    missing: silentDisputes,
  });

  /* 6. 文风：新闻腔是「新闻摘要套壳」的典型特征 */
  const hits = BANNED_PHRASES.filter((phrase) => fullStory.includes(phrase));
  checks.push({
    id: "tone",
    label: "去新闻腔",
    status: hits.length === 0 ? "pass" : hits.length <= 2 ? "warn" : "fail",
    detail:
      hits.length === 0
        ? "没有检测到新闻腔用语"
        : `出现新闻腔：${hits.join("、")}${mode === "humor_daily" ? "（幽默日报可少量戏仿）" : ""}`,
    ratio: hits.length === 0 ? 1 : hits.length <= 2 ? 0.55 : 0,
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
  const structureStatus: CheckStatus = stitched ? "warn" : lengthRatio >= 0.55 ? "pass" : "fail";
  checks.push({
    id: "structure",
    label: "成篇连贯",
    status: structureStatus,
    detail: stitched
      ? "full_story 与结构段落几乎等长且逐段包含，疑似直接拼接"
      : `full_story 长度为结构段落的 ${Math.round(lengthRatio * 100)}%`,
    ratio: structureStatus === "pass" ? 1 : structureStatus === "warn" ? 0.55 : 0,
    missing: [],
  });

  const totalWeight = checks.reduce((sum, item) => sum + (WEIGHTS[item.id] ?? 1), 0);
  const earned = checks.reduce(
    (sum, item) => sum + (WEIGHTS[item.id] ?? 1) * ratioScore(item.status),
    0,
  );
  const score = Math.round((earned / totalWeight) * 100);
  const level: CheckStatus =
    score >= policy.minCheckScore ? "pass" : score >= policy.minCheckScore - 15 ? "warn" : "fail";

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

export function withJudge(report: FactCheckReport, judge: JudgeResult): FactCheckReport {
  return { ...report, judge };
}
