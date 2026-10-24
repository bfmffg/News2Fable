# News2Fable

把一篇新闻转成**事实可控**的童话、寓言或幽默日报。

输入可以是新闻 URL 或纯文本。系统会先抽出结构化 JSON 事实，再按保真度 `fidelity`（0–100）生成严格类型的故事 JSON，适合给孩子解释时事，或做成轻松的「今日寓言」。

默认走 **本地 GGUF**（`node-llama-cpp`），可完全离线。没有本地模型时，可改用 OpenAI 兼容 API。

## 核心流程

1. **抽取正文**：粘贴文本，或服务端用 `@mozilla/readability` + `jsdom` 抓取 URL。
2. **事实抽取**（`lib/extractor.ts`）：模型只输出结构化事实，每条都带 `evidence`（原文逐字片段）：

```json
{
  "headline": "",
  "core_event": "",
  "entities": [{ "name": "", "type": "person|organization|place|group|other", "role": "", "evidence": "" }],
  "timeline": [{ "time": "", "event": "", "evidence": "" }],
  "numbers": [{ "value": "", "unit": "", "meaning": "", "evidence": "" }],
  "causal_links": [{ "cause": "", "effect": "", "evidence": "" }],
  "disputes": [{ "topic": "", "positions": [], "evidence": "" }],
  "uncertain": []
}
```

3. **证据定位**（`lib/grounding.ts`）：服务端把每条 `evidence` 拿回正文做逐字/近似匹配，算出 `grounding.coverage`。定位不到的条目标黄；数字类事实若正文里找不到，直接剔除。定位率低于阈值时，带着「哪几条找不到」重抽一轮。
4. **故事骨架**（`lib/generator.ts`）：按 `fidelity` 策略 + 模式生成 `title / beginning / conflict / resolution / moral / character_mapping`，并校验映射覆盖率，不达标就带缺失清单重试。
5. **成篇**：单独一次调用把骨架写成连贯的 `full_story`（纯文本，不是结构拼接），并检查长度与新闻腔。
6. **一致性核查**（`lib/consistency.ts`）：数字、实体出场、事件覆盖、因果、争议、文风、成篇性七项确定性打分；不通过则带问题重写一次。

输出结构：

```json
{
  "title": "",
  "beginning": "",
  "conflict": "",
  "resolution": "",
  "moral": "",
  "character_mapping": [
    {
      "real_entity": "",
      "fable_role": "",
      "relation_basis": "power|interest|behavior|function",
      "power_position": "",
      "interest": "",
      "description": ""
    }
  ],
  "full_story": "",
  "fidelity_used": 85,
  "fidelity_policy": {},
  "extracted_facts": {},
  "fact_check": {},
  "generation": {}
}
```

提示词全部集中在 `lib/prompts.ts`，按 `fidelity` / `mode` / `age` 动态组装。Zod schema 在 `lib/types.ts`。模型后端抽象在 `lib/provider.ts`。

## 环境要求

- **Node.js 24.22.1+**（见 `.nvmrc` 与 `package.json` 的 `engines`）。下限由安全版本决定：24.22.1 修复了 2026-10-21 安全发布中的 Brotli 解码器越界写（CVE-2026-111497，可导致 RCE）等 HIGH 级漏洞，低于该版本不要再用于生产。
- npm 10+
- 可选：本机已编译/预编译的 `node-llama-cpp` 二进制，以及一份 Instruct 版 GGUF

确认版本：

```bash
node -v
# 期望：v24.22.1 或更高
```

## 安装依赖

```bash
cd news2fable
copy .env.example .env.local
npm install
```

macOS / Linux 把 `copy` 换成 `cp`。

### 关于 `node-llama-cpp`

这个包带有 llama.cpp 的预编译二进制（Windows / macOS / Linux 常见平台）。**本项目可以先不下载 GGUF、不编译 llama.cpp**，把依赖装上即可。

- 安装时如果尝试下载/编译原生库，可先跳过：

```powershell
$env:NODE_LLAMA_CPP_SKIP_DOWNLOAD="true"
npm install
```

- 原生模块没编过也不影响：把 `LLM_PROVIDER=openai` 配好后，UI 和两阶段流水线仍可运行。
- 以后要上本地 GGUF 时，再去掉该环境变量，重新 `npm install`，让 `node-llama-cpp` 补齐二进制。

Windows 若必须从源码编译：

1. 安装 [Visual Studio 2022 Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)，勾选「使用 C++ 的桌面开发」。
2. 安装 CMake、Python 3。
3. 有 NVIDIA GPU 时再装 CUDA Toolkit，并把 `LLAMA_GPU_LAYERS` 调到 20–40 或 `-1`。

## 下载推荐 GGUF 模型

把文件放到 `models/`（该目录下的 `*.gguf` 已被 gitignore）。推荐：

| 用途 | 模型 | 量化 |
| --- | --- | --- |
| 中文效果较好 | [Qwen2.5-7B-Instruct-GGUF](https://huggingface.co/Qwen/Qwen2.5-7B-Instruct-GGUF) | `Q4_K_M` |
| 内存较小 | 同系列 3B Instruct | `Q4_K_M` |

示例（需要 [Hugging Face CLI](https://huggingface.co/docs/huggingface_hub/guides/cli) 或浏览器手动下载）：

```bash
huggingface-cli download Qwen/Qwen2.5-7B-Instruct-GGUF qwen2.5-7b-instruct-q4_k_m.gguf --local-dir ./models
```

然后在 `.env.local` 里设置：

```bash
LLM_PROVIDER=local
LLAMA_MODEL_PATH=./models/qwen2.5-7b-instruct-q4_k_m.gguf
LLAMA_CONTEXT_SIZE=8192
LLAMA_GPU_LAYERS=0
```

CPU 可把 `LLAMA_GPU_LAYERS` 保持 `0`。有独显再逐步加大。

## 环境变量

完整示例见 `.env.example`。

| 变量 | 说明 |
| --- | --- |
| `LLM_PROVIDER` | `local` / `openai` / `llama_server` / `auto` |
| `LLAMA_MODEL_PATH` | GGUF 路径 |
| `LLAMA_CONTEXT_SIZE` | 上下文长度，7B Q4 建议 8192 |
| `LLAMA_GPU_LAYERS` | GPU 卸载层数，`0` 为纯 CPU，`-1` 尽量全卸载 |
| `LLAMA_MAX_TOKENS` | 单次生成上限（采样温度由 fidelity 策略决定，不单独配置） |
| `OPENAI_API_KEY` | OpenAI 兼容接口密钥 |
| `OPENAI_BASE_URL` | 默认 `https://api.openai.com/v1`，也可指向 LM Studio / vLLM / Ollama |
| `OPENAI_MODEL` | 备用模型名 |
| `LLAMA_SERVER_BASE_URL` | 独立 llama.cpp server 地址，如 `http://127.0.0.1:8080/v1` |
| `LLAMA_SERVER_MODEL` | llama.cpp server 的模型名（默认 `local-model`） |
| `EXTRACT_TIMEOUT_MS` | 抓取新闻超时 |
| `ARTICLE_MAX_CHARS` | 送入模型的正文截断长度（默认 5000，和上下文预算匹配） |
| `LLM_TIMEOUT_MS` | 单次模型调用超时 |
| `LLM_MAX_ATTEMPTS` | 结构化输出最多尝试次数（含修复重试） |
| `EXTRACT_MAX_ROUNDS` | 证据定位率过低时的重抽轮数 |
| `EXTRACT_ACCEPT_COVERAGE` | 定位率达到该值即停止重抽（默认 0.7） |

`auto`：本地 GGUF 文件存在就用本地，否则回退到 OpenAI 兼容接口，再否则用 llama.cpp server。

## 本地运行

```bash
npm run dev
```

打开 [http://localhost:3000](http://localhost:3000)。

如果 Turbopack 对原生模块不友好，改用：

```bash
npm run dev:webpack
```

生产构建：

```bash
npm run build
npm start
```

首次本地推理会加载 GGUF，可能需要 10–60 秒；之后走进程内单例缓存。

## 保真度

`fidelity` 不是一句提示词，而是由 `lib/fidelity.ts` 换算成的策略对象，同时控制提示词约束强度、采样温度、数字/命名策略，以及生成后核查的通过线。

| 区间 | 提示词约束 | 数字 | 命名 | 温度 |
| --- | --- | --- | --- | --- |
| 90–100 | 只换包装，禁止新增事件/对话/数据 | 逐字保留，不得四舍五入 | 保留真名，映射只解释角色功能 | 0.14–0.26 |
| 50–89 | 可映射角色，事件顺序与结果不变 | 可改写但需可回指 | 允许映射为角色 | 0.34–0.54 |
| 0–49 | 可大幅拟人夸张，禁止新增关键事实 | 可意象化，需留回溯线索 | 可自由命名 | 0.72–0.88 |

生成模式：童话、寓言、幽默日报。界面可查看抽取事实（含原文引证）、角色映射（含映射依据与理由）、保真度策略与逐项核查结果，并支持复制 / 导出 Markdown、浏览器 `localStorage` 历史。

## 免责声明

- 这是故事化转写工具，**不是新闻生产系统**。
- 即便保真度设为 100，语言模型仍可能遗漏、压缩或轻微改写细节。
- 不确定信息应落在 `uncertain` 中，不得写成确定事实；请始终对照原始报道。
- 不适合直接用于传播时政结论、医疗或法律建议。

## 项目结构

```text
news2fable/
├── app/
│   ├── page.tsx                 # 主界面（两阶段编排）
│   ├── layout.tsx
│   ├── api/
│   │   ├── extract/route.ts     # 抓正文 + 抽事实（含证据定位）
│   │   ├── generate/route.ts    # 事实 → 骨架 → 成篇 → 核查
│   │   └── status/route.ts      # 模型后端状态
│   └── globals.css
├── lib/
│   ├── provider.ts              # 后端抽象：local / openai / llama_server
│   ├── llm.ts                   # 结构化补全（多轮修复）+ 纯文本补全
│   ├── llama.ts                 # node-llama-cpp 单例
│   ├── extractor.ts             # 第一阶段：抽取 + 重抽
│   ├── generator.ts             # 第二阶段：骨架 → 成篇 → 核查 → 重写
│   ├── grounding.ts             # 原文证据定位与幻觉数字剔除
│   ├── consistency.ts           # 生成后确定性核查
│   ├── fidelity.ts              # 保真度策略（提示词 + 阈值 + 温度）
│   ├── prompts.ts               # 全部提示词，按参数动态组装
│   ├── api-error.ts             # 错误码 → HTTP 状态与提示
│   └── types.ts                 # Zod + JSON Schema + TypeScript
├── components/
│   ├── InputPanel.tsx
│   ├── ResultView.tsx
│   ├── FactsPanel.tsx           # 抽取事实 + 原文引证
│   ├── CharacterMapping.tsx     # 映射依据与理由
│   └── FidelityReport.tsx       # 保真度策略 + 逐项核查
├── models/                      # GGUF（gitignore）
├── .env.example
└── package.json
```
