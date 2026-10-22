import type {
  FidelityBand,
  FidelityPolicySnapshot,
  NamingPolicy,
  NumberPolicy,
} from "@/lib/types";

/**
 * 难点 2「保真度真正可控」的核心。
 *
 * fidelity 不是一句「请尽量忠实」的提示词，而是一个可执行的策略对象：
 * 它同时决定 ① 提示词里的约束语句强度 ② 采样温度 ③ 数字/命名策略
 * ④ 生成后一致性核查的通过阈值 ⑤ 事件覆盖率的硬指标。
 *
 * 这样同一套代码在 20 和 95 之间会真正产生行为差异，而不是靠模型自觉。
 */
export type FidelityPolicy = {
  fidelity: number;
  band: FidelityBand;
  label: string;
  summary: string;
  /** 采样温度：高保真必须低温，否则模型会顺手编细节 */
  temperature: number;
  numberPolicy: NumberPolicy;
  namingPolicy: NamingPolicy;
  /** 生成后核查要求：时间线事件至少被覆盖多少 */
  minEventCoverage: number;
  /** 实体进入 character_mapping 的最低比例 */
  minMappingCoverage: number;
  /** 一致性核查总分低于该值视为不通过，触发重写 */
  minCheckScore: number;
  /** 拼进提示词的强约束段落（按档位完全不同） */
  constraints: string[];
  /** 界面用的短文案 */
  ui: {
    headline: string;
    body: string;
    bullets: string[];
  };
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function fidelityBand(fidelity: number): FidelityBand {
  if (fidelity >= 90) return "high";
  if (fidelity >= 50) return "medium";
  return "playful";
}

/** 0-100 → 可执行策略。同一档位内部也做线性插值，避免 51 和 89 行为完全一样。 */
export function buildFidelityPolicy(rawFidelity: number): FidelityPolicy {
  const fidelity = clamp(Math.round(Number.isFinite(rawFidelity) ? rawFidelity : 50), 0, 100);
  const band = fidelityBand(fidelity);

  if (band === "high") {
    // 90-100：几乎只换包装
    const t = (fidelity - 90) / 10; // 0..1
    return {
      fidelity,
      band,
      label: "高保真 · 只换包装",
      summary: "人名、机构、数字、因果高度保留，故事只是换了一种讲法。",
      temperature: round(0.26 - t * 0.12),
      numberPolicy: "verbatim",
      namingPolicy: "verbatim",
      minEventCoverage: round(0.8 - t * 0.05),
      minMappingCoverage: 1,
      minCheckScore: 82,
      constraints: [
        `本次保真度 ${fidelity}/100，属于【高保真】区间（90–100）：几乎只更换叙述包装，不更换事实。`,
        "1. 人名、机构名、地名必须原样保留，不得替换成动物或虚构角色名；character_mapping 只解释「它在故事里承担什么角色」，不能用来改名。",
        "2. 数字必须逐字保留（含单位、百分比、时间），不得四舍五入，不得改写成「很多」「不少」「一些」。",
        "3. 因果关系必须与 causal_links 完全一致，禁止新增、删除或颠倒因果。",
        "4. 禁止新增原文没有的事件、对话、人物、数据；只允许补充不改变事实的感官描写与过渡句。",
        "5. 不得使用「据悉」「记者」「报道称」「据了解」等新闻腔，也不得写成新闻摘要。",
        "6. 争议点必须双方（或多方）都出现，不能只写一方立场。",
      ],
      ui: {
        headline: "高保真",
        body: "人名、时间、数字尽量原样留下，只换孩子能懂的说法。",
        bullets: ["真名保留", "数字逐字", "因果不改", "禁止新增情节"],
      },
    };
  }

  if (band === "medium") {
    // 50-89：适度寓言化
    const t = (fidelity - 50) / 39; // 0..1
    return {
      fidelity,
      band,
      label: "适度寓言化",
      summary: "事件顺序、结果、关键数字不变，允许把机构与人物映射成角色。",
      temperature: round(0.34 + (1 - t) * 0.2),
      numberPolicy: "explained",
      namingPolicy: "mapped",
      minEventCoverage: round(0.5 + t * 0.18),
      minMappingCoverage: 0.7,
      minCheckScore: 66,
      constraints: [
        `本次保真度 ${fidelity}/100，属于【适度寓言化】区间（50–89）：可以换角色，但不能换事实。`,
        "1. 可以把真实实体映射成角色（兔子、灯塔看守、村庄议会等），但 character_mapping 必须一一对应，real_entity 使用原文名称。",
        "2. 事件顺序、结果、争议各方必须与抽取事实一致，不得调换因果方向。",
        "3. 数字可以改写成更易懂的说法（如「20 个座位」→「二十把小椅子」），但不得改变量级，且故事里要能回指真实数字。",
        "4. 允许补充氛围、对白、场景细节，但不得发明新的核心情节，也不得改变结局。",
        "5. uncertain 中的内容不得写成确定事实。",
        "6. 必须读起来像故事，不能是新闻摘要套上一层「从前」。",
      ],
      ui: {
        headline: "适度寓言化",
        body: "事件与结果不变，允许把机构、人物映射成角色。",
        bullets: ["角色映射", "事件不变", "数字可解释", "结局不改"],
      },
    };
  }

  // 0-49：高度童话化
  const t = fidelity / 49; // 0..1
  return {
    fidelity,
    band: "playful",
    label: "高度童话化",
    summary: "包装可以夸张、拟人、幽默，但核心事实与结局不能改。",
    temperature: round(0.72 + (1 - t) * 0.16),
    numberPolicy: "symbolic",
    namingPolicy: "free",
    minEventCoverage: round(0.32 + t * 0.16),
    minMappingCoverage: 0.4,
    minCheckScore: 50,
    constraints: [
      `本次保真度 ${fidelity}/100，属于【高度童话化】区间（0–49）：可以大胆改包装，但不能改事实骨架。`,
      "1. 可以大幅拟人、夸张、幽默化，可以给角色起童话名字（如「耳朵长长的信使」）。",
      "2. 但每个角色都必须能回溯到真实实体，character_mapping.real_entity 写原文名称。",
      "3. 结局不能与事实相反；核心冲突不能替换成原文没有的矛盾。",
      "4. 不得新增原文没有的关键事实：新的数字、新的人物、新的因果都不允许。",
      "5. 允许把数字变成意象（如「二十盏小灯」），但必须在映射或故事中留下可回溯的线索。",
      "6. 优先保证童话感：有场景、有动作、有节奏，而不是把事实清单换个说法。",
    ],
    ui: {
      headline: "高度童话化",
      body: "包装可以夸张，但不能改写核心结局，也不能凭空造事实。",
      bullets: ["自由拟人", "数字意象化", "结局不改", "禁止新事实"],
    },
  };
}

export function policySnapshot(policy: FidelityPolicy): FidelityPolicySnapshot {
  return {
    fidelity: policy.fidelity,
    band: policy.band,
    label: policy.label,
    summary: policy.summary,
    temperature: policy.temperature,
    number_policy: policy.numberPolicy,
    naming_policy: policy.namingPolicy,
    min_event_coverage: policy.minEventCoverage,
    min_mapping_coverage: policy.minMappingCoverage,
    min_check_score: policy.minCheckScore,
  };
}

/** 从历史记录里恢复策略（历史存的是快照，避免版本漂移）。 */
export function policyFromSnapshot(snapshot: FidelityPolicySnapshot): FidelityPolicy {
  const base = buildFidelityPolicy(snapshot.fidelity);
  return {
    ...base,
    temperature: snapshot.temperature,
    numberPolicy: snapshot.number_policy,
    namingPolicy: snapshot.naming_policy,
    minEventCoverage: snapshot.min_event_coverage,
    minMappingCoverage: snapshot.min_mapping_coverage,
    minCheckScore: snapshot.min_check_score,
  };
}
