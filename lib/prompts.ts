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

/**
 * 「span 先行」模式：把原文切成编号片段，模型先选片段再复制。
 * 好处是把「组织语言」这一步从抽取里彻底拿掉 —— 模型只需要做选择题 + 复制。
 */
const SPAN_RULES = `【span 先行（本模式的核心规则）】
原文在下方以编号片段的形式给出，每条形如 [S12] 一段原文。
1. 先为每条事实选定一个片段编号，写进 span 字段（例如 "S12"）。选片段的标准：这段话里能同时看到这条事实的关键信息。
2. 然后从【该片段内部】复制一段连续字符作为 evidence，不要跨片段拼。
3. 如果一个片段里放不下这条事实，说明它其实包含两个事实：拆成两条，各选一个片段。
4. span 填错不会让事实通过：服务端会用 evidence 回原文重新对齐。但填对能让重抽提示更准确，所以请认真选。`;

export function buildFactExtractionSystemPrompt(input: { spanMode?: boolean } = {}): string {
  const spanRules = input.spanMode ? `\n${SPAN_RULES}\n` : "";
  return `你是新闻事实抽取器，不是评论员，也不是故事作者。你的唯一任务是把原文中【明确写出】的信息抄成结构化 JSON。

铁律（违反任何一条都算失败）：
1. 只记录原文逐字写出的内容。禁止推断动机、禁止补全背景、禁止换算单位、禁止把两句话总结成一句新事实。
2. 每条事实都必须带 evidence：从原文【原样复制】的连续片段（10–60 字，至少 8 个汉字）。
   - 必须连续：中间不能跳过任何字，不能把不相邻的两处文字用逗号、顿号、省略号连起来；
   - 必须逐字：不能替换近义词、不能调整语序、不能补主语、不能改成第三人称转述；
   - 不能只写「……」「原文未提及」这类占位符。
3. 原文没写的字段：字符串给 ""，数组给 []。宁可留空，不可猜测。
4. 不做道德评价，不判断对错，不补充常识背景。
5. 人名、机构名、地名保持原文用词，不翻译、不缩写、不替换成代称。
6. 数字只抄原文写法（如"20 个""3.5%""两小时"），不要换算成别的单位或四舍五入；
   numbers[].value 必须与原文写法一致，且该条 evidence 里（或紧邻位置）必须出现这个数字本身。
7. 争议点只记录原文呈现的分歧：谁说了什么、谁反对什么。只有一方发声时，positions 只放这一方，不要替另一方编造立场；positions 里的句子同样要逐字摘自原文。
8. 无法确认是否成立的信息放进 uncertain，不要写进 core_event / timeline。
${spanRules}
【正误对照】（这是最容易出错的地方，务必看清）
原文：市图书馆新增 20 个儿童阅读座位，周末延长开放两小时。
- 正确 evidence：「市图书馆新增 20 个儿童阅读座位」
- 错误 evidence：「图书馆增加了二十个座位」（改写，且数字换了写法）
- 错误 evidence：「新增座位，方便儿童阅读」（拼接 + 推断动机）
- 错误 evidence：「新增 20 个座位…周末延长开放」（用省略号跳过原文内容）

【输出前自检】
逐条把 evidence 拿回原文里搜索一遍：
- 搜得到 → 保留；
- 搜不到 → 说明你在改写，请重新从原文复制那一句；
- 原文确实没写 → 直接删掉这条事实，不要编一句「差不多」的话来凑。
自检不通过就不要输出。

字段定义：
- headline：一句话事实标题，不含评价。
- core_event：2-3 句客观陈述，只包含原文明确给出的事实。
- entities：关键实体。name 用原文名称；type 只能是 person/organization/place/group/other；role 写它在事件中实际做了什么（不是头衔宣传）；evidence 原文片段；span 片段编号。
- timeline：按时间顺序的关键事件。time 用原文说法（没有就 ""）；event 一句话；evidence 原文片段；span 片段编号。
- numbers：重要数字、比例、时间、金额。value 只写数字部分；unit 写单位；meaning 写这个数字指什么；evidence 原文片段；span 片段编号。
- causal_links：原文明确给出的因果（"因为…所以…""为了…""导致…"）。原文没有明确因果就给空数组，不要用常识补。
- disputes：争议点。topic 写争议是什么；positions 写各方说法（原文引述，不加工）；evidence 原文片段；span 片段编号。
- uncertain：原文含糊、双方说法冲突、信息缺失的地方。

${JSON_ONLY_RULE}`;
}

export function buildFactExtractionUserPrompt(input: {
  title?: string;
  content: string;
  /** span 先行模式下传入编号片段（已渲染成 [S1] … 的文本） */
  spanText?: string;
}): string {
  const title = input.title?.trim() ? `给定标题：${input.title.trim()}\n\n` : "";
  if (input.spanText) {
    return `${title}请抽取下面新闻的关键事实。原文已切成编号片段，请先选片段（span）再从片段里逐字复制 evidence。\n\n【原文片段】\n${input.spanText}`;
  }
  return `${title}请抽取下面新闻的关键事实。记住：evidence 必须是原文中【连续、逐字】的片段，输出前逐条回原文核对一遍。\n\n${input.content}`;
}

/**
 * 难点 1 的重抽提示：把「哪几条证据在原文里定位不到」以及「原文最接近的片段」直接告诉模型。
 *
 * 关键是给出可抄的东西：只说「找不到」时模型往往换个说法继续编，
 * 给出原文片段后它才有机会把 evidence 换回逐字引用。
 */
export function buildFactExtractionRetryPrompt(input: {
  title?: string;
  content: string;
  unverified: string[];
  previous: string;
  /** span 先行模式下传入编号片段 */
  spanText?: string;
}): string {
  const title = input.title?.trim() ? `给定标题：${input.title.trim()}\n\n` : "";
  const list = input.unverified.slice(0, 12).map((item) => `- ${item}`).join("\n");
  const spanNote = input.spanText
    ? `\n本模式要求 span 先行：每条事实先选一个编号片段，再从该片段内部复制连续字符。上面提示里给出的片段编号，就是原文里能支撑这条事实的位置。\n`
    : "";
  const source = input.spanText
    ? `原文片段（唯一依据，编号不可改）：\n${input.spanText}`
    : `原文（唯一依据）：\n${input.content}`;
  return `${title}上一轮抽取中，下面这些事实的 evidence 在原文里【定位不到】，说明你改写了原文、拼接了不相邻的句子，或者凭常识补全了：

${list || "- （无）"}
${spanNote}
处理方式（必须逐条执行）：
1. 如果这条事实原文确实写了：直接从我给出的「原文最接近的片段」里复制连续字符作为 evidence，并把这个片段的编号填进 span，不要自己重新组织语言。
2. 如果原文没有写：删除这条事实（以及对应的数字/因果），不要编造证据来凑。
3. 删除后如果某个分类空了，就保留空数组，不要为了凑数量新增原文没有的内容。
4. 其余已经定位成功的字段保持不变。

上一轮输出（供参考，可修正）：
${input.previous}

${source}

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

/**
 * 难点 2 的辅助：把「必须出现的事实」整理成一份清单。
 * 小模型很难自己从一大坨 JSON 里挑重点，显式清单能显著降低漏写率。
 */
function mustKeepChecklist(facts: ExtractedFacts): string {
  const numbers = facts.numbers
    .map((item) => `${item.value}${item.unit}${item.meaning ? `（${item.meaning}）` : ""}`)
    .join("；");
  const events = facts.timeline
    .map((item) => `${item.time ? `${item.time} ` : ""}${item.event}`)
    .join("；");
  const disputes = facts.disputes
    .map((item) => `${item.topic}（${item.positions.join(" / ") || "原文只呈现一方"}）`)
    .join("；");

  return `【必现清单】（生成后会被逐项核查，任何一项缺失都算不合格）
- 数字：${numbers || "（原文无关键数字）"}
- 事件：${events || "（原文无明确时间线）"}
- 争议：${disputes || "（原文无争议）"}`;
}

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
4. 用户消息里的【必现清单】是验收清单：清单上的每个数字、每个事件都要在 beginning / conflict / resolution 中出现一次。
5. ${JSON_ONLY_RULE}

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

${mustKeepChecklist(input.facts)}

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
  // span 先行在生成侧的体现：高保真不再允许「自由改写」，必须复用原文关键短语
  const phraseRule =
    policy.fidelity >= 80
      ? `10. 高保真要求「原文短语复用」：用户消息里【必须保留的原文关键短语】中的每一条，都要在正文里原样出现一次（可以嵌在你的句子里，但字词顺序不能改）。这不是建议，写完后会被逐条核对。`
      : "";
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
9. 写完后自查用户消息里的【必现清单】：每个数字、每个事件、每个争议方都要在正文里出现过；缺哪个就补进最合适的那一段，不要另起一段清单。
${phraseRule}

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
  /** 高保真时由 pickKeyPhrases 生成的原文关键短语 */
  keyPhrases?: string[];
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

${mustKeepChecklist(input.facts)}
${
  input.keyPhrases && input.keyPhrases.length > 0
    ? `
【必须保留的原文关键短语】（以下每条都要在正文里逐字出现一次，可以嵌进你自己的句子里）
${input.keyPhrases.map((phrase) => `- ${phrase}`).join("\n")}
`
    : ""
}

【必须保留的事实】
核心事件：${input.facts.core_event}
关键数字：${input.facts.numbers.map((item) => `${item.value}${item.unit}（${item.meaning}）`).join("；") || "（无）"}
时间线：${input.facts.timeline.map((item) => `${item.time || "某时"} ${item.event}`).join("；") || "（无）"}
因果：${input.facts.causal_links.map((item) => `${item.cause} → ${item.effect}`).join("；") || "（无）"}
争议：${input.facts.disputes.map((item) => `${item.topic}（${item.positions.join(" / ")}）`).join("；") || "（无）"}
不得当成确定事实：${input.facts.uncertain.join("；") || "（无）"}

请直接写故事正文。`;
}

/**
 * 核查不通过时的重写提示。
 *
 * 与旧版的区别：不再只说「补回缺失的数字/事件」，
 * 而是把每一条失败项（哪个数字、哪个事件、哪一方立场）作为待办清单交给模型，
 * 并明确要求「只改问题、别动已经写对的部分」，避免越改越差。
 */
export function buildFullStoryRepairPrompt(input: {
  story: string;
  feedback: string[];
  policy: FidelityPolicy;
  mode: GenerationMode;
}): string {
  const list = input.feedback.map((item, index) => `${index + 1}. ${item}`).join("\n");
  return `上一版${MODE_NAMES[input.mode]}没有通过事实一致性核查。下面是【必须逐条修掉】的问题清单：

${list}

重写要求：
1. 逐条对照上面的清单修改，每一条都要能在新版本里找到对应的处理结果；不要只挑好改的改。
2. 已经写对的场景、语气、角色关系保留，不要整篇推倒重来，也不要因为修改而丢掉别的事实。
3. 不得为了补数字/事件而新增原文没有的人物、情节或数据；补不进去的事实，用它原本出现的那句话的意思写进场景里。
4. 仍然是纯文本，5–8 段，不要出现字段名、"开端：""冲突："这类标签，也不要解释你改了什么。

【本次保真度】${input.policy.fidelity}/100 · ${input.policy.label}
${input.policy.constraints.slice(0, 4).join("\n")}

上一版故事：
${input.story}

请直接输出重写后的故事正文。`;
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
