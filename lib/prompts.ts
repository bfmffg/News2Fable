import type { FidelityPolicy } from "@/lib/fidelity";
import type {
  AgeHint,
  ExtractedFacts,
  GenerationMode,
  StoryStructure,
} from "@/lib/types";

/**
 * 所有提示词集中在这里，并且按 fidelity / mode / age 动态组装。
 * 上层（extractor / generator）不再拼接任何提示词片段。
 */

const JSON_ONLY_RULE = `只输出一个合法 JSON 对象：不要 Markdown 代码块，不要注释，不要前后解释。字符串内引号必须转义，不要输出尾随逗号。`;

const MODE_NAMES: Record<GenerationMode, string> = {
  fairy_tale: "童话",
  fable: "寓言",
  humor_daily: "幽默日报",
};

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/* ------------------------------------------------------------------ *
 * 第一阶段：事实抽取
 * ------------------------------------------------------------------ */

export function buildFactExtractionSystemPrompt(): string {
  return `你是新闻事实抽取器，不是评论员，也不是故事作者。你的唯一任务是把原文中【明确写出】的信息抄成结构化 JSON。

铁律（违反任何一条都算失败）：
1. 只记录原文逐字写出的内容。禁止推断动机、禁止补全背景、禁止换算单位、禁止把两句话总结成一句新事实。
2. 每条事实都必须带 evidence：从原文【原样复制】的连续片段（10-60 字）。不得改写、不得拼接不相邻的两处文字、不得用"……"省略。
3. 原文没写的字段：字符串给 ""，数组给 []。宁可留空，不可猜测。
4. 不做道德评价，不判断对错，不补充常识背景。
5. 人名、机构名、地名保持原文用词，不翻译、不缩写、不替换成代称。
6. 数字只抄原文写法（如"20 个""3.5%""两小时"），不要换算成别的单位或四舍五入。
7. 争议点只记录原文呈现的分歧：谁说了什么、谁反对什么。只有一方发声时，positions 只放这一方，不要替另一方编造立场。
8. 无法确认是否成立的信息放进 uncertain，不要写进 core_event / timeline。

字段定义：
- headline：一句话事实标题，不含评价。
- core_event：2-3 句客观陈述，只包含原文明确给出的事实。
- entities：关键实体。name 用原文名称；type 只能是 person/organization/place/group/other；role 写它在事件中实际做了什么（不是头衔宣传）；evidence 原文片段。
- timeline：按时间顺序的关键事件。time 用原文说法（没有就 ""）；event 一句话；evidence 原文片段。
- numbers：重要数字、比例、时间、金额。value 只写数字部分；unit 写单位；meaning 写这个数字指什么；evidence 原文片段。
- causal_links：原文明确给出的因果（"因为…所以…""为了…""导致…"）。原文没有明确因果就给空数组，不要用常识补。
- disputes：争议点。topic 写争议是什么；positions 写各方说法（原文引述，不加工）；evidence 原文片段。
- uncertain：原文含糊、双方说法冲突、信息缺失的地方。

${JSON_ONLY_RULE}`;
}

export function buildFactExtractionUserPrompt(input: { title?: string; content: string }): string {
  const title = input.title?.trim() ? `给定标题：${input.title.trim()}\n\n` : "";
  return `${title}请抽取下面新闻的关键事实。记住：evidence 必须是原文逐字片段。\n\n${input.content}`;
}

/**
 * 难点 1 的重抽提示：把「哪几条证据在原文里定位不到」直接告诉模型，
 * 让它删掉编造的事实或换回原文片段，而不是笼统地"再试一次"。
 */
export function buildFactExtractionRetryPrompt(input: {
  title?: string;
  content: string;
  unverified: string[];
  previous: string;
}): string {
  const title = input.title?.trim() ? `给定标题：${input.title.trim()}\n\n` : "";
  const list = input.unverified.slice(0, 12).map((item) => `- ${item}`).join("\n");
  return `${title}上一轮抽取中，下面这些事实的 evidence 在原文里【找不到】，说明你改写了原文或凭常识补全了：

${list || "- （无）"}

处理方式（必须执行）：
1. 如果这条事实原文确实写了，请把 evidence 换成原文中真实存在的连续片段（逐字复制）。
2. 如果原文没有写，请直接删除这条事实，不要编造证据来凑。
3. 其余字段保持不变，不要新增原文没有的内容。

上一轮输出（供参考，可修正）：
${input.previous}

原文（唯一依据）：
${input.content}

请重新输出完整的抽取 JSON。${JSON_ONLY_RULE}`;
}

/* ------------------------------------------------------------------ *
 * 第二阶段 A：故事骨架
 * ------------------------------------------------------------------ */

function modeStyleForStructure(mode: GenerationMode): string {
  switch (mode) {
    case "fairy_tale":
      return `模式 = 童话：温柔、具体、有画面感，适合讲给孩子听。冲突要能被孩子理解成"想要什么、被什么挡住"，结局给出温暖的落点。`;
    case "fable":
      return `模式 = 寓言：角色功能鲜明，冲突对应现实中的利益或权力矛盾，结尾用一句克制的寓意点题，不要说教过火。`;
    case "humor_daily":
      return `模式 = 幽默日报：像给朋友讲今天的新闻段子，语气轻快、略带反讽。可以戏仿新闻口吻，但事实不能变形，不许人身攻击。`;
  }
}

function ageInstruction(ageHint: AgeHint | undefined, policy: FidelityPolicy): string {
  switch (ageHint) {
    case "6-8":
      return "目标读者 6–8 岁：短句、具体动作、少抽象词，避免血腥、恐慌和复杂制度名词。";
    case "9-12":
      return "目标读者 9–12 岁：可以解释利益冲突和规则，仍避免血腥与仇恨煽动。";
    case "13+":
      return "目标读者 13 岁以上：可以保留制度与利益层面的复杂性，语气仍需清楚。";
    case "all":
      return "目标读者为全年龄：用最清楚的语言，敏感细节用中性词带过。";
    default:
      return `年龄未指定：请根据模式与保真度判断，并写入 age_suggestion。当前保真度 ${policy.fidelity}（${policy.label}）。`;
  }
}

/**
 * 难点 3：角色映射规则。要求映射基于权力/利益/行为/功能关系，
 * 并且必须写出理由（description），而不是随手把机构变成兔子。
 */
const MAPPING_RULES = `角色映射规则（必须遵守）：
1. character_mapping 必须覆盖原文中的关键实体，real_entity 使用原文名称，不要自创新实体。
2. 每个映射的依据只能是下面四种之一，写入 relation_basis：
   - power：谁有权决定、谁被决定、谁能否决；
   - interest：谁获益、谁受损、谁在争取什么；
   - behavior：谁做了什么关键动作（宣布、拒绝、承诺、巡视…）；
   - function：它在事件链条中承担什么功能（决策者、执行者、受影响者、监督者）。
3. power_position 写它在事件中的位置（如"决定者""被影响者""执行者""质疑者"）。
4. interest 写它的利益诉求，必须来自原文；原文没写就留 ""。
5. description 写"为什么这样映射"，要引用该实体在事件中的具体行为或处境。禁止只写"因为它是主角""为了有趣"。
6. fable_role 的功能必须与真实关系同构：掌权者→有权威的角色，受影响者→弱势角色，质疑者→提出异议的角色。禁止随机分配动物。`;

/**
 * 难点 4：明确要求"像故事"，而不是新闻摘要套壳。
 */
const ANTI_SUMMARY_RULES = `语言要求（决定成败）：
1. 必须读起来像真正的{NAME}，不是把新闻摘要换几个词。
2. 禁止用"据悉""据报道""记者了解到""近日，某地……"开头；第一句直接从场景、动作或人物处境进入。
3. 每个段落都要有具体动作、对话或感官细节，不能只罗列信息。
4. 结构字段是骨架不是成稿：beginning 建立处境，conflict 让两种力量正面相撞，resolution 给出与事实一致的结果，moral 用一句孩子能记住的话收尾，但不要说教。`;

export function buildStoryStructureSystemPrompt(input: {
  policy: FidelityPolicy;
  mode: GenerationMode;
  ageHint?: AgeHint;
}): string {
  const { policy, mode } = input;
  const name = MODE_NAMES[mode];
  return `你是"事实可控"的故事改编者。你只能基于已抽取的事实 JSON 写作，不能回头发明新闻细节。

【保真度约束】本次保真度 ${policy.fidelity}/100，策略：${policy.label}。
${policy.constraints.join("\n")}

【${name}风格】
${modeStyleForStructure(mode)}

【读者】
${ageInstruction(input.ageHint, policy)}

${MAPPING_RULES}

${ANTI_SUMMARY_RULES.replace("{NAME}", name)}

【硬性约束】
1. extracted_facts.uncertain 里的内容不得写成确定事实。
2. 不得新增 extracted_facts 中不存在的数字、人物、机构、事件。
3. 争议点必须多方呈现，不能只写一方立场。
4. ${JSON_ONLY_RULE}

【输出字段】
- title：故事标题（不要用新闻标题，要有${name}味道）
- beginning：进入故事世界，交代角色与处境
- conflict：核心矛盾，必须对应 timeline 中的关键事件
- resolution：结果，必须与事实结果一致
- moral：一句寓意或今日提示，不得歪曲事实
- character_mapping：见上方映射规则，至少覆盖 ${percent(policy.minMappingCoverage)} 的关键实体
- age_suggestion：如"8–10岁"`;
}

export function buildStoryStructureUserPrompt(input: {
  title?: string;
  facts: ExtractedFacts;
  policy: FidelityPolicy;
  mode: GenerationMode;
}): string {
  const optionalTitle = input.title?.trim() ? `\n可选标题参考（可以改写）：${input.title.trim()}` : "";
  return `请根据下列已抽取事实，生成故事骨架 JSON。
模式：${MODE_NAMES[input.mode]}（${input.mode}）
保真度：${input.policy.fidelity}/100 · ${input.policy.label} · ${input.policy.summary}${optionalTitle}

extracted_facts =
${JSON.stringify(input.facts, null, 2)}`;
}

/* ------------------------------------------------------------------ *
 * 第二阶段 B：完整故事（独立成篇）
 * ------------------------------------------------------------------ */

function modeStyleForFullStory(mode: GenerationMode): string {
  switch (mode) {
    case "fairy_tale":
      return `语言风格：温柔、有画面。多用光、声音、气味、触感这类感官细节；句子短，节奏慢一点；可以有一点点小魔法，但魔法不能改变事实结果。`;
    case "fable":
      return `语言风格：克制、清晰。角色功能一眼可辨（谁决定、谁承受、谁质疑）；少形容词，多动作；结尾一句点题，不重复解释寓意。`;
    case "humor_daily":
      return `语言风格：口语、短句、轻微反讽，像给朋友讲今天的新闻段子。可以用"你猜怎么着""结果呢"这类口语转折，但不能造谣、不能人身攻击、不能把事实讲反。`;
  }
}

export function buildFullStorySystemPrompt(input: {
  policy: FidelityPolicy;
  mode: GenerationMode;
  ageHint?: AgeHint;
}): string {
  const { policy, mode } = input;
  const name = MODE_NAMES[mode];
  return `你是${name}作者。现在给你一个已经定好的故事骨架和事实清单，请把它写成一篇完整、连贯、可以直接朗读的${name}。

写作要求：
1. 输出纯文本，不要 JSON，不要任何字段名或标签，不要"以下是故事"这类开场白。
2. 禁止逐段拼接骨架：不要出现"开端：""冲突：""结局："，也不要把骨架三段原句照抄后连起来。
3. 段落之间要有因果和情绪推进：上一段结尾发生的事，要成为下一段开头的原因。
4. 第一句直接进入场景（时间、地点、动作或声音），不要"从前有一个故事"式空转。
5. 保留骨架里已经确定的人物关系、冲突与结局，不得改动事实。
6. 全文 5–8 段，每段 3–6 句，适合朗读；对话要单独成句。
7. 最后一段自然收束到 moral 的意思，但不要原样抄写 moral 句子，也不要写"这个故事告诉我们"之外的作者旁白。
8. 不要出现"据悉""记者""报道称""据了解""采访"等新闻用语。

${modeStyleForFullStory(mode)}

【保真度约束】本次保真度 ${policy.fidelity}/100，策略：${policy.label}。
${policy.constraints.join("\n")}

【读者】
${ageInstruction(input.ageHint, policy)}`;
}

export function buildFullStoryUserPrompt(input: {
  structure: StoryStructure;
  facts: ExtractedFacts;
  policy: FidelityPolicy;
  mode: GenerationMode;
}): string {
  const mapping = input.structure.character_mapping
    .map(
      (item) =>
        `- ${item.real_entity} → ${item.fable_role}（${item.relation_basis}｜${item.power_position || "位置未标注"}）`,
    )
    .join("\n");

  return `模式：${MODE_NAMES[input.mode]}｜保真度 ${input.policy.fidelity}/100｜${input.policy.label}

【故事骨架】
标题：${input.structure.title}
开端：${input.structure.beginning}
冲突：${input.structure.conflict}
结局：${input.structure.resolution}
寓意：${input.structure.moral}

【角色映射】
${mapping || "（无）"}

【必须保留的事实】
核心事件：${input.facts.core_event}
关键数字：${input.facts.numbers.map((item) => `${item.value}${item.unit}（${item.meaning}）`).join("；") || "（无）"}
时间线：${input.facts.timeline.map((item) => `${item.time || "某时"} ${item.event}`).join("；") || "（无）"}
因果：${input.facts.causal_links.map((item) => `${item.cause} → ${item.effect}`).join("；") || "（无）"}
争议：${input.facts.disputes.map((item) => `${item.topic}（${item.positions.join(" / ")}）`).join("；") || "（无）"}
不得当成确定事实：${input.facts.uncertain.join("；") || "（无）"}

请直接写故事正文。`;
}

/** 核查不通过时的重写提示：只给问题清单，不重写骨架。 */
export function buildFullStoryRepairPrompt(input: {
  story: string;
  issues: string[];
  policy: FidelityPolicy;
}): string {
  return `上一版故事没有通过事实一致性核查。问题如下：

${input.issues.map((issue, index) => `${index + 1}. ${issue}`).join("\n")}

请重写整篇故事：
- 必须补回上述缺失的数字、事件、因果或角色；
- 保留上一版中写得好的场景与语气；
- 不要解释你改了什么，直接输出故事正文。

上一版故事：
${input.story}`;
}

/* ------------------------------------------------------------------ *
 * 可选：LLM 语义核查
 * ------------------------------------------------------------------ */

export function buildFactCheckJudgeSystemPrompt(): string {
  return `你是事实核查员。给你「抽取事实」和「生成故事」，判断故事是否添加了原文没有的关键事实、是否扭曲因果、是否把不确定信息写成确定事实。

只关注【关键事实】：数字、人物身份、事件结果、因果关系、争议各方立场。
不关注：修辞、拟人、场景细节、情绪描写（这些是允许的文学加工）。

评分：
- 90-100：没有关键事实错误
- 60-89：有轻微模糊或省略，但无错误
- 0-59：出现原文没有的关键事实，或因果/结果被改写

${JSON_ONLY_RULE}
字段：verdict（pass/warn/fail）、score（0-100）、issues（具体问题，最多 8 条，每条指出故事中的哪句话与哪条事实冲突）。`;
}

export function buildFactCheckJudgeUserPrompt(input: {
  facts: ExtractedFacts;
  story: string;
  policy: FidelityPolicy;
}): string {
  return `保真度要求：${input.policy.fidelity}/100（${input.policy.label}）—— ${input.policy.summary}

【抽取事实】
${JSON.stringify(input.facts, null, 2)}

【生成故事】
${input.story}`;
}

/* ------------------------------------------------------------------ *
 * 通用修复提示
 * ------------------------------------------------------------------ */

export function buildJsonRepairPrompt(input: {
  schemaName: string;
  raw: string;
  issues: string;
}): string {
  return `上一次输出没有通过 ${input.schemaName} 的校验。

校验问题：
${input.issues}

上一次的原始输出：
${input.raw}

请只输出修正后的完整 JSON 对象：
- 补齐缺失字段，字段类型必须正确；
- 不要删除已经正确的字段；
- 不要输出任何解释或 Markdown 代码块。`;
}

export function buildTextRetryPrompt(input: { label: string; previous: string; issues: string }): string {
  return `上一次的${input.label}输出不合格：${input.issues}

上一次输出：
${input.previous}

请重新完整输出，不要解释、不要重复上一版的问题。`;
}
