import type { AgeHint, ExtractedFacts, GenerationMode } from "@/lib/types";
import { fidelityBand } from "@/lib/utils";

const JSON_ONLY_RULE = `只输出一个合法 JSON 对象，不要 Markdown 代码块，不要注释，不要额外说明。字符串内的引号必须转义。未知信息用空字符串或空数组，不要编造。`;

export function buildFactExtractionSystemPrompt(): string {
  return `你是新闻事实抽取器，不是评论员，也不是故事作者。

任务：从给定新闻中抽出可核验的关键事实，供后续改写成童话/寓言。必须忠实于原文。

规则：
1. 只记录原文明确写出的人、事、时、地、因、数字、引语。
2. 不要推断动机、不要站队、不要给道德评价。
3. 不确定的内容放入 uncertain，不要写进 what / key_events。
4. 人名、机构名、地名保持原文用词。
5. ${JSON_ONLY_RULE}

JSON 字段：
- headline: 一句话事实标题
- who: 关键人物/机构
- what: 发生了什么（客观陈述）
- when: 时间
- where: 地点
- why: 原文给出的原因；没有则空字符串
- key_events: 按时间顺序的关键事件
- numbers_and_quotes: 重要数字与直接引语
- uncertain: 原文含糊、双方说法不一、或缺失的信息`;
}

export function buildFactExtractionUserPrompt(input: {
  title?: string;
  content: string;
}): string {
  const title = input.title?.trim() ? `给定标题：${input.title.trim()}\n\n` : "";
  return `${title}请抽取下面新闻的关键事实：\n\n${input.content}`;
}

function fidelityInstruction(fidelity: number): string {
  const band = fidelityBand(fidelity);
  if (band === "high") {
    return `保真度 ${fidelity}（高度保留事实）：
- 人名、机构、时间、地点、数字必须与 extracted_facts 一致，禁止改名成动物，除非 character_mapping 里同时给出真实对应。
- 不得新增事件、对话、数据或因果关系。
- 故事外壳要薄：用孩子能懂的语言复述事实，而不是另写一篇无关童话。`;
  }
  if (band === "medium") {
    return `保真度 ${fidelity}（适度寓言化）：
- 事件顺序、结果、关键数字必须来自 extracted_facts。
- 可以把真实实体映射成角色（兔子、灯塔看守、村庄议会等），但 mapping 必须一一对应。
- 允许比喻和少量场景描写，禁止发明新的核心情节。`;
  }
  return `保真度 ${fidelity}（高度童话化 / 幽默化）：
- 可以用夸张、拟人、幽默包装，但结局不能与关键事实相反。
- 数字若被改写成意象，必须在 character_mapping 或故事里能回指真实数字。
- 仍禁止引入 extracted_facts 中不存在的核心事件。`;
}

function modeInstruction(mode: GenerationMode): string {
  switch (mode) {
    case "fairy_tale":
      return `生成模式 = 童话：温柔、具体、有画面；适合讲给孩子听。结构是「从前……后来……终于……」。`;
    case "fable":
      return `生成模式 = 寓言：角色功能鲜明，冲突对应现实矛盾，结尾用一句克制的寓意点题，不要说教过火。`;
    case "humor_daily":
      return `生成模式 = 幽默日报：像给朋友讲今天的新闻段子，语气轻快、略带反讽，但仍要对齐事实，不要变成谣言或人身攻击。`;
  }
}

function ageInstruction(ageHint: AgeHint | undefined, fidelity: number): string {
  switch (ageHint) {
    case "6-8":
      return "目标读者 6–8 岁：短句、具体动作、少抽象词，避免血腥与恐慌细节。";
    case "9-12":
      return "目标读者 9–12 岁：可以解释利益冲突，仍避免血腥与仇恨煽动。";
    case "13+":
      return "目标读者 13 岁以上：可以保留制度/利益层面的复杂性，语气仍需清楚。";
    case "all":
      return "目标读者为全年龄：用最清楚的语言，敏感细节用中性词带过。";
    default:
      return `年龄建议请根据模式与保真度自行判断，并写入 age_suggestion。高保真时事讲解偏 10 岁以上；低保真童话可低至 6 岁。当前保真度 ${fidelity}。`;
  }
}

export function buildStorySystemPrompt(input: {
  fidelity: number;
  mode: GenerationMode;
  ageHint?: AgeHint;
}): string {
  return `你是「事实可控」的故事改编者。你只能基于已经抽取好的 JSON 事实写作，不能回头发明新闻细节。

${fidelityInstruction(input.fidelity)}

${modeInstruction(input.mode)}

${ageInstruction(input.ageHint, input.fidelity)}

结构要求：
- beginning：进入故事世界，交代角色与处境
- conflict：核心矛盾，必须对应 key_events
- resolution：结果，必须对应事实结果
- moral：一句寓意或今日提示，不要歪曲事实
- character_mapping：每个重要真实实体都要有角色映射
- full_story：把 beginning + conflict + resolution 连成完整可读故事，可在末尾保留 moral
- age_suggestion：例如「8–10岁」

硬性约束：
1. extracted_facts.uncertain 里的内容不得写成确定事实。
2. 不得出现「根据最新报道」「记者获悉」等新闻腔，除非幽默日报模式需要轻微戏仿。
3. ${JSON_ONLY_RULE}`;
}

export function buildStoryUserPrompt(input: {
  title?: string;
  extractedFacts: ExtractedFacts;
  fidelity: number;
  mode: GenerationMode;
}): string {
  const optionalTitle = input.title?.trim() ? `\n可选标题参考：${input.title.trim()}` : "";
  return `请根据下列已抽取事实，生成结构化故事 JSON。
模式：${input.mode}
保真度：${input.fidelity}
${optionalTitle}

extracted_facts =
${JSON.stringify(input.extractedFacts, null, 2)}`;
}

export function buildJsonRepairPrompt(input: {
  schemaName: string;
  raw: string;
  issues: string;
}): string {
  return `上一次输出不是合法且完整的 ${input.schemaName} JSON。
校验问题：
${input.issues}

原始输出：
${input.raw}

请只输出修正后的完整 JSON 对象，不要解释。`;
}
