# News2Fable

把一篇新闻转成**事实可控**的童话、寓言或幽默日报。

输入可以是新闻 URL 或纯文本。系统会先抽出结构化 JSON 事实，再按保真度 `fidelity`（0–100）生成严格类型的故事 JSON，适合给孩子解释时事，或做成轻松的「今日寓言」。

默认走 **本地 GGUF**（`node-llama-cpp`），可完全离线。没有本地模型时，可改用 OpenAI 兼容 API。

## 核心流程

1. **抽取正文**：粘贴文本，或服务端用 `@mozilla/readability` + `jsdom` 抓取 URL。
2. **事实抽取**：模型只输出 `who / what / when / where / why / key_events / numbers_and_quotes / uncertain`。
3. **故事生成**：基于抽取结果 + 保真度 + 模式，输出：

```json
{
  "title": "",
  "beginning": "",
  "conflict": "",
  "resolution": "",
  "moral": "",
  "character_mapping": [{ "real_entity": "", "fable_role": "", "description": "" }],
  "full_story": "",
  "fidelity_used": 85,
  "extracted_facts": {}
}
```

提示词全部集中在 `lib/prompts.ts`。Zod schema 在 `lib/types.ts`。本地模型由 `lib/llama.ts` 单例缓存。

## 环境要求

- **Node.js 24.9+**（本仓库按 24.9 开发，见 `.nvmrc` 与 `package.json` 的 `engines`）
- npm 10+
- 可选：本机已编译/预编译的 `node-llama-cpp` 二进制，以及一份 Instruct 版 GGUF

确认版本：

```bash
node -v
# 期望：v24.9.x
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
LLAMA_CONTEXT_SIZE=4096
LLAMA_GPU_LAYERS=0
```

CPU 可把 `LLAMA_GPU_LAYERS` 保持 `0`。有独显再逐步加大。

## 环境变量

完整示例见 `.env.example`。

| 变量 | 说明 |
| --- | --- |
| `LLM_PROVIDER` | `local` / `openai` / `auto` |
| `LLAMA_MODEL_PATH` | GGUF 路径 |
| `LLAMA_CONTEXT_SIZE` | 上下文长度，7B Q4 建议 4096 |
| `LLAMA_GPU_LAYERS` | GPU 卸载层数，`0` 为纯 CPU，`-1` 尽量全卸载 |
| `LLAMA_MAX_TOKENS` | 单次生成上限 |
| `LLAMA_TEMPERATURE` | 基础温度，高保真时会再压低 |
| `OPENAI_API_KEY` | OpenAI 兼容接口密钥 |
| `OPENAI_BASE_URL` | 默认 `https://api.openai.com/v1`，也可指向 LM Studio / vLLM / Ollama |
| `OPENAI_MODEL` | 备用模型名 |
| `EXTRACT_TIMEOUT_MS` | 抓取新闻超时 |
| `ARTICLE_MAX_CHARS` | 送入模型的正文截断长度 |

`auto`：本地 GGUF 文件存在就用本地，否则回退到 OpenAI 兼容接口。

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

| 区间 | 行为 |
| --- | --- |
| 90–100 | 高度保留事实：人名、时间、数字尽量原样，只换孩子能懂的说法 |
| 50–80 | 适度寓言化：事件与结果不变，允许角色映射 |
| 0–40 | 高度童话化 / 幽默化：包装可以夸张，但不能改写核心结局 |

生成模式：童话、寓言、幽默日报。界面还提供年龄建议、一键复制 / 导出 Markdown、浏览器 `localStorage` 历史。

## 免责声明

- 这是故事化转写工具，**不是新闻生产系统**。
- 即便保真度设为 100，语言模型仍可能遗漏、压缩或轻微改写细节。
- 不确定信息应落在 `uncertain` 中，不得写成确定事实；请始终对照原始报道。
- 不适合直接用于传播时政结论、医疗或法律建议。

## 项目结构

```text
news2fable/
├── app/
│   ├── page.tsx                 # 主界面
│   ├── layout.tsx
│   ├── api/
│   │   ├── extract/route.ts     # 新闻提取 + 事实抽取
│   │   ├── generate/route.ts    # 童话生成
│   │   └── status/route.ts      # 模型配置状态
│   └── globals.css
├── lib/
│   ├── llama.ts                 # node-llama-cpp 单例
│   ├── llm.ts                   # 本地 / OpenAI 统一入口
│   ├── extractor.ts
│   ├── generator.ts
│   ├── prompts.ts
│   └── types.ts                 # Zod + TypeScript
├── components/
│   ├── InputPanel.tsx
│   ├── ResultView.tsx
│   └── CharacterMapping.tsx
├── models/                      # GGUF（gitignore）
├── .env.example
└── package.json
```
