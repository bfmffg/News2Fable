"use client";

import { useCallback, useEffect, useState } from "react";
import { BookMarked } from "lucide-react";
import { toast } from "sonner";
import { HistoryPanel } from "@/components/HistoryPanel";
import { DEFAULT_INPUT, InputPanel, type InputState } from "@/components/InputPanel";
import { ResultView } from "@/components/ResultView";
import { Badge } from "@/components/ui/badge";
import { ApiError, getJson, postJson } from "@/lib/client-api";
import { clearHistory, deleteHistoryItem, loadHistory, saveHistoryItem } from "@/lib/history";
import type {
  Article,
  ExtractedFacts,
  ExtractResponse,
  ExtractionMeta,
  FableOutput,
  HistoryItem,
} from "@/lib/types";

type BusyState = "idle" | "extracting" | "generating";

type StatusPayload = {
  llm: {
    configured: string;
    active: "local" | "openai" | "llama_server" | "unconfigured";
    label: string;
    local: { path: string; exists: boolean };
    openai: { ready: boolean; model: string };
    llamaServer: { ready: boolean; baseUrl: string };
  };
  localModel: {
    exists: boolean;
    loaded: boolean;
  };
};

/** 把服务端的错误码翻译成用户能操作的提示。 */
function describeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const hint = error.hint ? ` ${error.hint}` : "";
    return `${error.message}${hint}`;
  }
  return error instanceof Error ? error.message : fallback;
}

function toastError(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    const description = [error.hint, error.detail?.split("\n")[0]].filter(Boolean).join(" · ");
    toast.error(error.message, description ? { description, duration: 8000 } : undefined);
    return;
  }
  toast.error(error instanceof Error ? error.message : fallback);
}

export default function HomePage() {
  const [input, setInput] = useState<InputState>(DEFAULT_INPUT);
  const [busy, setBusy] = useState<BusyState>("idle");
  const [article, setArticle] = useState<Article | null>(null);
  const [facts, setFacts] = useState<ExtractedFacts | null>(null);
  const [extraction, setExtraction] = useState<ExtractionMeta | null>(null);
  const [result, setResult] = useState<FableOutput | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [status, setStatus] = useState<StatusPayload | null>(null);
  /** 上一步失败的原因：常驻显示在结果区，避免「点了没反应还以为没生效」 */
  const [lastError, setLastError] = useState<string | null>(null);

  useEffect(() => {
    setHistory(loadHistory());
    void getJson<StatusPayload>("/api/status")
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const extractNews = useCallback(async (): Promise<{
    article: Article;
    facts: ExtractedFacts;
    extraction: ExtractionMeta;
  }> => {
    if (input.source === "url" && !input.url.trim()) {
      throw new Error("请填写新闻 URL");
    }
    if (input.source === "text" && input.text.trim().length < 20) {
      throw new Error("请粘贴更完整的新闻正文");
    }

    const payload = await postJson<ExtractResponse>("/api/extract", {
      title: input.title.trim() || undefined,
      url: input.source === "url" ? input.url.trim() : undefined,
      text: input.source === "text" ? input.text : undefined,
    });
    setArticle(payload.article);
    setFacts(payload.extracted_facts);
    setExtraction(payload.extraction);
    setResult(null);
    setLastError(null);
    return { article: payload.article, facts: payload.extracted_facts, extraction: payload.extraction };
  }, [input]);

  const generateStory = useCallback(
    async (extractedFacts: ExtractedFacts, currentArticle: Article | null) => {
      const payload = await postJson<FableOutput>("/api/generate", {
        article: currentArticle ?? undefined,
        extracted_facts: extractedFacts,
        title: input.title.trim() || currentArticle?.title,
        fidelity: input.fidelity,
        mode: input.mode,
        age_hint: input.ageHint,
        fact_check: input.deepCheck ? "llm" : undefined,
      });
      setResult(payload);
      setHistory(
        saveHistoryItem({
          result: payload,
          sourcePreview: currentArticle?.content || input.text || input.url,
        }),
      );
      return payload;
    },
    [input],
  );

  const handleExtract = async () => {
    setBusy("extracting");
    try {
      const { facts: extracted } = await extractNews();
      if (extracted.grounding.coverage < 0.7) {
        toast.warning(
          `事实已抽出，但证据定位率只有 ${Math.round(extracted.grounding.coverage * 100)}%，请核对标黄条目`,
        );
      } else {
        toast.success("关键事实已抽出，可以核对后生成故事");
      }
    } catch (error) {
      const message = describeError(error, "抽取失败");
      setLastError(message);
      toastError(error, "抽取失败");
    } finally {
      setBusy("idle");
    }
  };

  const handleGenerate = async () => {
    if (!facts) {
      toast.error("请先抽取关键事实");
      return;
    }
    setBusy("generating");
    try {
      const payload = await generateStory(facts, article);
      setLastError(null);
      if (payload.fact_check.level === "fail") {
        toast.warning(`故事已生成，但一致性核查未通过（${payload.fact_check.score} 分）`, {
          description: "可在「保真核查」里查看缺失的数字或事件，建议提高保真度后重试。",
        });
      } else {
        toast.success(`故事已生成 · 核查 ${payload.fact_check.score} 分`);
      }
    } catch (error) {
      const message = describeError(error, "生成失败");
      setLastError(message);
      toastError(error, "生成失败");
    } finally {
      setBusy("idle");
    }
  };

  const handleConvertAll = async () => {
    setBusy("extracting");
    try {
      const extracted = await extractNews();
      setBusy("generating");
      await generateStory(extracted.facts, extracted.article);
      toast.success("已完成事实抽取并生成故事");
    } catch (error) {
      const message = describeError(error, "转换失败");
      setLastError(message);
      toastError(error, "转换失败");
    } finally {
      setBusy("idle");
    }
  };

  const statusLabel = status?.llm.label ?? "正在检测模型…";
  const modelReady =
    status?.llm.active === "openai" ||
    status?.llm.active === "llama_server" ||
    (status?.llm.active === "local" && status.localModel.exists);
  const statusVariant = modelReady ? "default" : "outline";

  return (
    <div className="mx-auto min-h-screen max-w-[1400px] px-4 py-5 sm:px-6 lg:px-8">
      <header className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 items-center justify-center rounded-xl bg-moss text-white shadow-paper">
            <BookMarked className="h-4 w-4" />
          </div>
          <div>
            <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-gold">News2Fable</p>
            <h1 className="font-serif text-xl text-ink sm:text-2xl">把新闻变成孩子也能听懂的故事</h1>
            <p className="mt-1 max-w-2xl text-xs leading-5 text-ink-muted">
              先抽出带原文证据的结构化事实，再按保真度写故事，最后做一次事实一致性核查。
            </p>
          </div>
        </div>
        <Badge variant={statusVariant} className="w-fit shrink-0 text-[11px]">
          {statusLabel}
          {status?.localModel.exists ? " · 已找到 GGUF" : " · 尚未放入模型"}
        </Badge>
      </header>

      {/* 左栏固定宽度、右栏自适应：结果区能拿到更多横向空间，左栏也不至于被拉得过长 */}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)]">
        <InputPanel
          value={input}
          onChange={setInput}
          busy={busy}
          canGenerate={Boolean(facts)}
          onExtract={handleExtract}
          onGenerate={handleGenerate}
          onConvertAll={handleConvertAll}
        />
        <ResultView
          busy={busy}
          error={lastError}
          article={article}
          facts={facts}
          extraction={extraction}
          result={result}
        />
      </div>

      <div className="mt-5">
        <HistoryPanel
          items={history}
          onRestore={(item) => {
            setResult(item.result);
            setFacts(item.result.extracted_facts);
            setExtraction(null);
            setInput((current) => ({
              ...current,
              title: item.title,
              fidelity: item.fidelity,
              mode: item.mode,
            }));
            toast.message("已载入历史记录");
          }}
          onDelete={(id) => setHistory(deleteHistoryItem(id))}
          onClear={() => {
            setHistory(clearHistory());
            toast.message("历史已清空");
          }}
        />
      </div>

      <footer className="mt-8 border-t border-border/80 pt-4 text-[11px] leading-5 text-ink-muted">
        保真度只约束模型写作，不保证零幻觉。高保真适合讲解时事，低保真适合幽默包装。核查分数是机械比对结果，仍需人工判断。生成内容不能替代原始新闻，请以可信信源为准。
      </footer>
    </div>
  );
}
