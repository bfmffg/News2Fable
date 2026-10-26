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
const SPAN_RULES = `【span 先行】原文按编号给出，编号只有 S1、S2… 一直到最后一个片段，不存在更大的编号。每条事实先选一个编号写进 span（只填编号本身，不要填原文，也不要自己编编号；不确定就留 ""），再从该片段里连续复制 evidence；一个片段放不下就拆成两条。`;

/**
 * 分字段抽取（本地小模型专用）。
 *
 * 为什么要拆：3B 一次填 6 个数组时几乎必然出错（实体给空数组、把 16.4% 当成实体、
 * evidence 只写一个数字）。实测同一篇文章、同一个模型，只让它抽 entities 时能准确给出
 * 人和机构 + 逐字 evidence。所以把「一次填 6 个格子」拆成「一次填 1–2 个格子」，
 * 每步的 JSON 结构简单到小模型也能照做。
 */
const SPLIT_PARTS = {
  overview: {
    fields: "headline / core_event",
    task: `这一步只做两件事：
1. headline：一句话标题（不超过 20 字）。
2. core_event：2-3 句客观陈述，说明发生了什么事。`,
  },
  entities: {
    fields: "entities",
    task: `这一步只找「人 / 机构 / 组织」（如 詹宇波、上海社会科学院经济研究所、中国）。
数字、百分比、金额、时间、事件、地点【都不要】写进 entities。
每个实体给 name（照抄原文）、type（person / organization / group / place）、evidence（原文中连续的一句，至少 10 字）。
找不到就输出 {"entities":[]}，不要编。`,
  },
  facts: {
    fields: "numbers / timeline",
    task: `这一步只做两件事：
1. numbers：原文里出现的数字（16.4%、8万亿元、22%、20 个…）。value 照抄原文写法，unit 填单位（%、万亿元、个），meaning 一句话说明这个数字指什么。
2. timeline：带时间的动作或变化（"2023年起"、"下周一"…）。time 照抄原文的时间说法。
   【不要把数字写进 timeline，也不要把事件写进 numbers。】`,
  },
  relations: {
    fields: "causal_links / disputes",
    task: `这一步只做两件事：
1. causal_links：原文明确写出的因果（"因为…所以…"、"…是为了…"）。cause 和 effect 分开写，只写原文说过的，不要自己推理。
2. disputes：原文里出现分歧的话题。positions 只能写原文真的出现过的立场，只有一方发声就只写一方，【不要替另一方编立场】。`,
  },
} as const;

export type SplitExtractionPart = keyof typeof SPLIT_PARTS;

export function buildSplitExtractionSystemPrompt(part: SplitExtractionPart): string {
  const config = SPLIT_PARTS[part];
  return `你是新闻事实抽取器：只抄原文，不评论、不推断、不写故事。

铁律：
1. evidence 必须是原文里【连续、逐字】的一段（10–60 字），不改词、不调序、不用省略号。
2. 原文没写的：字符串给 ""，数组给 []。宁可少写，也不要编。
3. 只输出 ${config.fields} 这几个字段，不要输出其他字段。

${config.task}

只输出 JSON，不要解释。`;
}

export function buildSplitExtractionUserPrompt(input: {
  part: SplitExtractionPart;
  title?: string;
  content: string;
  spanText?: string;
}): string {
  const title = input.title?.trim() ? `标题：${input.title.trim()}\n` : "";
  const body = input.spanText ?? input.content;
  const source = input.spanText ? "【原文片段】" : "【原文】";
  return `${title}${source}\n${body}\n\n请按要求输出 ${SPLIT_PARTS[input.part].fields} 的 JSON。`;
}

/**
 * 本地模型友好版提示词：短句 + 一条正例 + 两条反例。
 * 小模型对长段落服从度差，规则越短越容易被遵守，所以这里刻意压到 6 条以内。
 */
export function buildFactExtractionSystemPrompt(input: { spanMode?: boolean } = {}): string {
  const spanRules = input.spanMode ? `\n${SPAN_RULES}\n` : "";
  return `你是新闻事实抽取器：只抄原文，不评论、不推断、不写故事。

铁律：
1. evidence 必须是原文里【连续、逐字】的一段（10–60 字）。不改词、不调序、不拼接、不用省略号。
2. 原文没写的：字符串给 ""，数组给 []。
3. 数字照抄原文写法（20 个 / 3.5% / 两小时），不换算、不四舍五入。
4. 人名、机构名、地名照抄，不翻译、不缩写。
5. 只有一方发声的争议，不要替另一方编立场。
6. 拿不准的放进 uncertain。
${spanRules}
正例 / 反例（原文：市图书馆新增 20 个儿童阅读座位，周末延长开放两小时。）
✓ 「市图书馆新增 20 个儿童阅读座位」
✗ 「图书馆增加了二十个座位」（改词又改数字）
✗ 「新增座位，方便儿童阅读」（拼接 + 推断动机）

自检：输出前把每条 evidence 回原文搜一遍，搜不到就删掉这条事实。

字段：headline（一句话标题）；core_event（2-3 句客观陈述）；entities（name/type/role/evidence/span）；timeline（time/event/evidence/span）；numbers（value/unit/meaning/evidence/span）；causal_links（cause/effect/evidence/span）；disputes（topic/positions/evidence/span）；uncertain。

【各字段放什么】（不要放错格子）
- entities 只放「人 / 机构 / 组织」（馆长、市图书馆、馆方）。数字、百分比、金额、时间、事件都不是实体。
- 数字（16.4%、8万亿元、20 个）一律放 numbers，放 entities 是错的。
- 事件（延长开放、新增座位）放 timeline，不要放 entities。
- 每个字段至少 1 条；如果某类事实文章里确实没有，就放空数组，不要硬凑。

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
 *
 * 本次加强：description 必须引用已验证事实（行为 / 立场 / 因果），
 * 这条会被 consistency 的「映射依据」检查逐条核对，光写「因为它是主角」会被判不合格。
 */
const MAPPING_RULES = `角色映射规则：
1. 覆盖所有关键实体，real_entity 用原文名称，不要自创实体。
2. relation_basis 只能取 power / interest / behavior / function 之一。
3. description 必须引用该实体在已验证事实里的具体行为、立场或因果（如「它新增了 20 个座位」「它以人手不足拒绝延长」）；禁止只写「因为它是主角」「为了有趣」这类功能类比。
4. power_position 写它在事件里的位置（决定者 / 执行者 / 被影响者 / 质疑者）；interest 写它的利益诉求，原文没写就留 ""。
5. fable_role 的功能要与真实关系同构：掌权者→有权威的角色，受影响者→弱势角色，质疑者→提异议的角色。禁止随机分配动物。`;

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
- age_suggestion：如"8–10岁"

【长度】（写长会让本地模型慢很多，务必遵守）
- title 12 字内；beginning / conflict / resolution 各 60–120 字；moral 一句，25 字内。
- 不要在字段里写小标题、编号或解释，直接写内容。`;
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

/**
 * 逐段生成（本地小模型专用）。
 *
 * 一次写整篇时，3B 写到第三段就忘了第一段要覆盖什么，覆盖率靠运气；
 * 而且它倾向于反复复读同一句。改成「一段一次调用 + 每段指定必须写到的 1–3 条事实」，
 * 覆盖率就变成结构性的保证，单段也不会跑飞。
 */
export function buildParagraphSystemPrompt(input: {
  policy: FidelityPolicy;
  mode: GenerationMode;
  ageHint?: AgeHint;
  role: string;
  index: number;
  total: number;
}): string {
  const name = MODE_NAMES[input.mode];
  return `你是${name}作者。这次只写【第 ${input.index} 段（共 ${input.total} 段），本段是「${input.role}」】，不要写其他段落。

写作要求：
1. 只输出这一段正文，纯文本。不要小标题、不要"第N段"、不要解释。
2. 本段 120–200 字，3–6 句。不要少于 100 字。
3. 第一句要能接上上一段结尾（不要重复上一段说过的话）。
4. 【本段必须写到的事实】里每一条都要在正文里出现，数字、人名、机构名照抄，不要改成"很多""不少"。
5. 不要出现"据悉""记者""报道称""据了解"。
6. 不要重复同一句话，每句都要往前推进。

【保真度约束】本次保真度 ${input.policy.fidelity}/100，策略：${input.policy.label}。
${input.policy.constraints.slice(0, 4).join("\n")}

【读者】
${ageInstruction(input.ageHint, input.policy)}`;
}

export function buildParagraphUserPrompt(input: {
  title?: string;
  role: string;
  index: number;
  total: number;
  goal: string;
  facts: string[];
  previousTail?: string;
  nextHint?: string;
}): string {
  const title = input.title?.trim() ? `故事标题：${input.title.trim()}\n` : "";
  const previous = input.previousTail?.trim()
    ? `上一段结尾（接着写，不要重复）：「…${input.previousTail.trim()}」\n`
    : "";
  const facts = input.facts.length
    ? `【本段必须写到的事实】\n${input.facts.map((fact) => `- ${fact}`).join("\n")}\n`
    : "【本段没有硬性事实要求，写场景与情绪即可】\n";
  const next = input.nextHint ? `写完这一段之后要讲：${input.nextHint}\n` : "";
  return `${title}${previous}本段任务：${input.goal}
${facts}${next}
请直接写第 ${input.index} 段的正文（${input.total} 段中的第 ${input.index} 段，120–200 字）。`;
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
      ? `9. 高保真要求复用原文短语：【必须保留的原文关键短语】里的每一条都要在正文里原样出现一次，字词顺序不能改。`
      : "";
  return `你是${name}作者。给你骨架和事实清单，请写成一篇连贯、可朗读的${name}。

写作要求：
1. 纯文本，不要 JSON、不要字段名、不要"以下是故事"。
2. 不要逐段拼接骨架，也不要出现"开端：""冲突：""结局："。
3. 第一句直接进场景（时间、地点、动作或声音）。
4. 5–8 段，每段 3–6 句；段落之间要有因果推进。全文 500–800 字，不要超过 900 字。
5. 不得改动事实：人物关系、冲突、结局、数字都要与事实一致。
6. 结尾落到 moral 的意思，但不要照抄 moral。
7. 不要"据悉""记者""报道称""据了解""采访"等新闻用语。
8. 写完自查【必现清单】：缺的数字、事件、争议方补进正文，不要另起一段清单。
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
