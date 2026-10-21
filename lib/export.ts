import { MODE_LABELS, type ExtractedFacts, type FableOutput } from "@/lib/types";

export function factsToMarkdown(facts: ExtractedFacts): string {
  const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).join("\n") : "- （无）");
  return [
    `**标题** ${facts.headline || "（无）"}`,
    `**谁** ${facts.who.join("、") || "（无）"}`,
    `**何事** ${facts.what || "（无）"}`,
    `**何时** ${facts.when || "（无）"}`,
    `**何地** ${facts.where || "（无）"}`,
    `**为何** ${facts.why || "（无）"}`,
    `**关键事件**\n${list(facts.key_events)}`,
    `**数字与引语**\n${list(facts.numbers_and_quotes)}`,
    `**不确定**\n${list(facts.uncertain)}`,
  ].join("\n\n");
}

export function fableToMarkdown(result: FableOutput): string {
  const mapping = result.character_mapping
    .map((item) => `| ${item.real_entity} | ${item.fable_role} | ${item.description} |`)
    .join("\n");

  return `# ${result.title}

> ${MODE_LABELS[result.mode]} · 保真度 ${result.fidelity_used} · 建议年龄 ${result.age_suggestion}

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

| 真实实体 | 童话角色 | 说明 |
| --- | --- | --- |
${mapping || "| （无） |  |  |"}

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
