import type { ExtractedFacts, FactDraft } from "@/lib/types";

/**
 * 难点 1「事实抽取的准确性与稳定性」的第二道防线。
 *
 * 提示词只能「要求」模型只抄原文，但模型仍会顺手改写或补全。
 * 这里把每条事实的 evidence 拿回正文做定位：
 *   - 逐字命中 → verified
 *   - 近似命中（bigram 覆盖率 ≥ 0.82）→ verified（容忍标点/空格差异）
 *   - 定位不到 → unverified，界面标黄
 *   - 数字类事实如果连数字本身都不在原文里，直接剔除（防止幻觉数字进入故事）
 */

const PLACEHOLDER = /(……|\.\.\.|原文未|未提及|无明确|不详)/;

export function normalizeForMatch(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[\p{P}\p{S}]+/gu, "");
}

function bigrams(text: string): string[] {
  if (text.length <= 1) return text ? [text] : [];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i += 1) out.push(text.slice(i, i + 2));
  return out;
}

/** evidence 的 bigram 有多少比例出现在正文里（方向性覆盖，不是对称相似度）。 */
export function coverageRatio(haystackNorm: string, needleNorm: string): number {
  const grams = bigrams(needleNorm);
  if (!grams.length) return 0;
  const pool = new Map<string, number>();
  for (const gram of bigrams(haystackNorm)) {
    pool.set(gram, (pool.get(gram) ?? 0) + 1);
  }
  let hit = 0;
  for (const gram of grams) {
    const left = pool.get(gram) ?? 0;
    if (left > 0) {
      hit += 1;
      pool.set(gram, left - 1);
    }
  }
  return hit / grams.length;
}

export type EvidenceMatch = {
  verified: boolean;
  method: "exact" | "fuzzy" | "none";
  similarity: number;
};

export function locateEvidence(articleNorm: string, evidence: string): EvidenceMatch {
  const raw = evidence.trim();
  if (!raw || PLACEHOLDER.test(raw)) {
    return { verified: false, method: "none", similarity: 0 };
  }
  const needle = normalizeForMatch(raw);
  if (!needle) return { verified: false, method: "none", similarity: 0 };

  // 短引文只接受逐字命中：「中国」「馆长」这类词太容易假阳性
  if (needle.length >= 4 && articleNorm.includes(needle)) {
    return { verified: true, method: "exact", similarity: 1 };
  }

  const similarity = coverageRatio(articleNorm, needle);
  const minLength = needle.length >= 8 ? 0.82 : 1.01;
  if (similarity >= minLength) {
    return { verified: true, method: "fuzzy", similarity };
  }
  return { verified: false, method: "none", similarity };
}

function digitsOf(text: string): string {
  return normalizeForMatch(text).replace(/[^\d.%]/g, "");
}

function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

export type VerifyResult = {
  facts: ExtractedFacts;
  /** 定位失败的证据，用于让模型重抽时知道自己错在哪 */
  unverifiedEvidence: string[];
};

export function verifyDraft(draft: FactDraft, articleContent: string): VerifyResult {
  const articleNorm = normalizeForMatch(articleContent);
  const unverified: string[] = [];
  const warnings: string[] = [];
  let total = 0;
  let verifiedCount = 0;

  const score = (evidence: string, label: string): boolean => {
    total += 1;
    const match = locateEvidence(articleNorm, evidence);
    if (match.verified) {
      verifiedCount += 1;
      return true;
    }
    unverified.push(`${label}：引文「${evidence.trim().slice(0, 60) || "（空）"}」在原文中找不到`);
    return false;
  };

  const entities = dedupeBy(draft.entities, (item) => normalizeForMatch(item.name)).map((item, index) => ({
    id: `e${index + 1}`,
    name: item.name.trim(),
    type: item.type,
    role: item.role.trim(),
    evidence: item.evidence.trim(),
    verified: score(item.evidence, `实体「${item.name.trim()}」`),
  }));

  const timeline = dedupeBy(draft.timeline, (item) => normalizeForMatch(item.event)).map((item, index) => ({
    id: `t${index + 1}`,
    time: item.time.trim(),
    event: item.event.trim(),
    evidence: item.evidence.trim(),
    verified: score(item.evidence, `时间线「${item.event.trim().slice(0, 24)}」`),
  }));

  // 数字事实：证据定位不到 + 数字本身也不在正文 → 判定为幻觉，直接剔除
  const numbers = dedupeBy(
    draft.numbers,
    (item) => `${normalizeForMatch(item.value)}|${normalizeForMatch(item.unit)}`,
  )
    .map((item, index) => {
      const evidenceOk = score(item.evidence, `数字「${item.value}${item.unit}」`);
      const digits = digitsOf(item.value);
      const digitInArticle = digits.length > 0 && articleNorm.includes(digits);
      if (!evidenceOk && !digitInArticle) {
        warnings.push(`数字「${item.value}${item.unit || ""}」既无原文证据、正文中也找不到，已剔除。`);
        return null;
      }
      return {
        id: `n${index + 1}`,
        value: item.value.trim(),
        unit: item.unit.trim(),
        meaning: item.meaning.trim(),
        evidence: item.evidence.trim(),
        verified: evidenceOk,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const causal_links = draft.causal_links.map((item, index) => ({
    id: `c${index + 1}`,
    cause: item.cause.trim(),
    effect: item.effect.trim(),
    evidence: item.evidence.trim(),
    verified: score(item.evidence, `因果「${item.cause.trim().slice(0, 20)}」`),
  }));

  const disputes = draft.disputes.map((item, index) => ({
    id: `d${index + 1}`,
    topic: item.topic.trim(),
    positions: item.positions.map((position) => position.trim()).filter(Boolean),
    evidence: item.evidence.trim(),
    verified: score(item.evidence, `争议「${item.topic.trim().slice(0, 20)}」`),
  }));

  const coverage = total === 0 ? 0 : verifiedCount / total;
  if (total > 0 && coverage < 0.7) {
    warnings.push(
      `证据定位率仅 ${Math.round(coverage * 100)}%，说明模型对原文有改写或补全，请重点核对标黄条目。`,
    );
  }

  return {
    facts: {
      headline: draft.headline.trim(),
      core_event: draft.core_event.trim(),
      entities,
      timeline,
      numbers,
      causal_links,
      disputes,
      uncertain: draft.uncertain.map((item) => item.trim()).filter(Boolean),
      grounding: {
        total,
        verified: verifiedCount,
        coverage: Math.round(coverage * 100) / 100,
        unverified,
        warnings,
      },
    },
    unverifiedEvidence: unverified,
  };
}
