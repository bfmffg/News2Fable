import {
  ENTITY_TYPE_LABELS,
  MODE_LABELS,
  RELATION_BASIS_LABELS,
  type ExtractedFacts,
  type FableOutput,
} from "@/lib/types";

export function factsToMarkdown(facts: ExtractedFacts): string {
  const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).join("\n") : "- （无）");
  const check = (verified: boolean) => (verified ? "✓ 原文可核对" : "⚠ 未在原文定位");

  const entities = facts.entities.length
    ? facts.entities
        .map(
          (item) =>
            `- **${item.name}**（${ENTITY_TYPE_LABELS[item.type]}）${item.role ? `：${item.role}` : ""}\n  - ${check(item.verified)}｜引文：${item.evidence || "（无）"}`,
        )
        .join("\n")
    : "- （无）";

  const timeline = facts.timeline.length
    ? facts.timeline
        .map((item) => `- ${item.time || "时间未注明"}｜${item.event}（${check(item.verified)}）`)
        .join("\n")
    : "- （无）";

  const numbers = facts.numbers.length
    ? facts.numbers
        .map((item) => `- ${item.value}${item.unit}｜${item.meaning || "—"}（${check(item.verified)}）`)
        .join("\n")
    : "- （无）";

  const causal = facts.causal_links.length
    ? facts.causal_links
        .map((item) => `- ${item.cause} → ${item.effect}（${check(item.verified)}）`)
        .join("\n")
    : "- （无）";

  const disputes = facts.disputes.length
    ? facts.disputes
        .map(
          (item) =>
            `- **${item.topic}**（${check(item.verified)}）\n${item.positions.map((position) => `  - ${position}`).join("\n")}`,
        )
        .join("\n")
    : "- （无）";

  return [
    `**标题** ${facts.headline || "（无）"}`,
    `**核心事件** ${facts.core_event || "（无）"}`,
    `**证据定位** ${facts.grounding.verified}/${facts.grounding.total}（${Math.round(facts.grounding.coverage * 100)}%）`,
    `**关键实体**\n${entities}`,
    `**时间线**\n${timeline}`,
    `**重要数字**\n${numbers}`,
    `**因果关系**\n${causal}`,
    `**争议点**\n${disputes}`,
    `**待确认**\n${list(facts.uncertain)}`,
    facts.grounding.warnings.length ? `**提示**\n${list(facts.grounding.warnings)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function fableToMarkdown(result: FableOutput): string {
  const mapping = result.character_mapping
    .map(
      (item) =>
        `| ${item.real_entity} | ${item.fable_role} | ${RELATION_BASIS_LABELS[item.relation_basis]} | ${item.power_position || "—"} | ${item.description} |`,
    )
    .join("\n");

  const checks = result.fact_check.checks
    .map(
      (check) =>
        `- ${check.status === "pass" ? "✅" : check.status === "warn" ? "⚠️" : "❌"} **${check.label}**：${check.detail}${
          check.missing.length ? `（缺：${check.missing.join("、")}）` : ""
        }`,
    )
    .join("\n");

  return `# ${result.title}

> ${MODE_LABELS[result.mode]} · 保真度 ${result.fidelity_used}（${result.fidelity_policy.label}） · 建议年龄 ${result.age_suggestion} · 核查 ${result.fact_check.score}/100

## 完整故事

${result.full_story}

## 结构

### 开端

${result.beginning}

### 冲突

${result.conflict}

### 结局

${result.resolution}

### 寓意

${result.moral}

## 角色映射

| 真实实体 | 故事角色 | 映射依据 | 事件中的位置 | 映射理由 |
| --- | --- | --- | --- | --- |
${mapping || "| （无） |  |  |  |  |"}

## 保真核查

${checks}

## 抽取的事实

${factsToMarkdown(result.extracted_facts)}

---

*由 News2Fable 生成。故事化转写不能替代原始新闻，请以可信信源为准。*
`;
}

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  document.body.removeChild(area);
}

export function downloadMarkdown(filename: string, markdown: string) {
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename.endsWith(".md") ? filename : `${filename}.md`;
  anchor.click();
  URL.revokeObjectURL(url);
}
