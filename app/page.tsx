"use client";

import { useCallback, useEffect, useState } from "react";
import { BookMarked } from "lucide-react";
import { toast } from "sonner";
import { HistoryPanel } from "@/components/HistoryPanel";
import { DEFAULT_INPUT, InputPanel, type InputState } from "@/components/InputPanel";
import { ResultView } from "@/components/ResultView";
import { Badge } from "@/components/ui/badge";
import { getJson, postJson } from "@/lib/client-api";
import { clearHistory, deleteHistoryItem, loadHistory, saveHistoryItem } from "@/lib/history";
import type { Article, ExtractedFacts, ExtractResponse, FableOutput, HistoryItem } from "@/lib/types";

type BusyState = "idle" | "extracting" | "generating";

type StatusPayload = {
  llm: {
    configured: string;
    active: "local" | "openai" | "unconfigured";
    label: string;
    local: { path: string; exists: boolean };
    openai: { ready: boolean; model: string };
  };
  localModel: {
    exists: boolean;
    loaded: boolean;
  };
};

export default function HomePage() {
  const [input, setInput] = useState<InputState>(DEFAULT_INPUT);
  const [busy, setBusy] = useState<BusyState>("idle");
  const [article, setArticle] = useState<Article | null>(null);
  const [facts, setFacts] = useState<ExtractedFacts | null>(null);
  const [result, setResult] = useState<FableOutput | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [status, setStatus] = useState<StatusPayload | null>(null);

  useEffect(() => {
    setHistory(loadHistory());
    void getJson<StatusPayload>("/api/status")
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const extractNews = useCallback(async (): Promise<{ article: Article; facts: ExtractedFacts }> => {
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
    setResult(null);
    return { article: payload.article, facts: payload.extracted_facts };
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
      await extractNews();
      toast.success("关键事实已抽出，可以生成故事");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "抽取失败");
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
      await generateStory(facts, article);
      toast.success("故事已生成");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "生成失败");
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
      toast.error(error instanceof Error ? error.message : "转换失败");
    } finally {
      setBusy("idle");
    }
  };

  const statusLabel = status?.llm.label ?? "正在检测模型…";
  const modelReady =
    status?.llm.active === "openai" || (status?.llm.active === "local" && status.localModel.exists);
  const statusVariant = modelReady ? "default" : "outline";

  return (
    <div className="mx-auto min-h-screen max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
      <header className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-1 flex h-11 w-11 items-center justify-center rounded-2xl bg-moss text-white shadow-paper">
            <BookMarked className="h-5 w-5" />
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-[0.22em] text-gold">News2Fable</p>
            <h1 className="font-serif text-3xl text-ink sm:text-4xl">把新闻变成孩子也能听懂的故事</h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-ink-muted">
              先抽取可核验事实，再按保真度写成童话、寓言或幽默日报。默认走本地 GGUF，没有模型时也可改用 OpenAI 兼容接口。
            </p>
          </div>
        </div>
        <Badge variant={statusVariant} className="w-fit">
          {statusLabel}
          {status?.localModel.exists ? " · 已找到 GGUF" : " · 尚未放入模型"}
        </Badge>
      </header>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
        <InputPanel
          value={input}
          onChange={setInput}
          busy={busy}
          canGenerate={Boolean(facts)}
          onExtract={handleExtract}
          onGenerate={handleGenerate}
          onConvertAll={handleConvertAll}
        />
        <ResultView busy={busy} article={article} facts={facts} result={result} />
      </div>

      <div className="mt-6">
        <HistoryPanel
          items={history}
          onRestore={(item) => {
            setResult(item.result);
            setFacts(item.result.extracted_facts);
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

      <footer className="mt-10 border-t border-border/80 pt-5 text-xs leading-6 text-ink-muted">
        保真度只约束模型写作，不保证零幻觉。高保真适合讲解时事，低保真适合幽默包装。生成内容不能替代原始新闻，请以可信信源为准。
      </footer>
    </div>
  );
}
