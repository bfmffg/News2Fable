"use client";

import { AlertTriangle, Copy, Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { CharacterMappingTable } from "@/components/CharacterMapping";
import { FactsPanel } from "@/components/FactsPanel";
import { FidelityReport } from "@/components/FidelityReport";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyText, downloadMarkdown, fableToMarkdown } from "@/lib/export";
import {
  FIDELITY_BAND_LABELS,
  MODE_LABELS,
  type Article,
  type ExtractedFacts,
  type ExtractionMeta,
  type FableOutput,
} from "@/lib/types";
import { cn } from "@/lib/utils";

type ResultViewProps = {
  busy: "idle" | "extracting" | "generating";
  /** 上一步的失败原因，常驻显示，避免用户以为「点了没反应」 */
  error?: string | null;
  article: Article | null;
  facts: ExtractedFacts | null;
  extraction: ExtractionMeta | null;
  result: FableOutput | null;
};

export function ResultView({ busy, error, article, facts, extraction, result }: ResultViewProps) {
  const handleCopy = async () => {
    if (!result) return;
    await copyText(fableToMarkdown(result));
    toast.success("已复制 Markdown");
  };

  const handleExport = () => {
    if (!result) return;
    downloadMarkdown(result.title || "news2fable", fableToMarkdown(result));
    toast.success("已导出 Markdown 文件");
  };

  const scoreTone =
    result?.fact_check.level === "pass"
      ? "bg-moss/10 text-moss"
      : result?.fact_check.level === "warn"
        ? "bg-amber-100 text-amber-700"
        : "bg-red-100 text-red-700";

  return (
    <Card className="min-h-[480px]">
      <CardHeader className="flex flex-col gap-3 pb-4 pt-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle className="text-base">{result?.title || article?.title || "生成结果"}</CardTitle>
          <CardDescription className="text-xs">
            {result
              ? "故事已按抽取事实生成，可在「保真核查」里逐项验收。"
              : facts
                ? "事实已抽出。先核对标黄条目，再点击「生成故事」。"
                : "结果会出现在这里。"}
          </CardDescription>
        </div>
        {result ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={handleCopy}>
              <Copy />
              复制
            </Button>
            <Button size="sm" onClick={handleExport}>
              <Download />
              导出 Markdown
            </Button>
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        {error ? (
          <div
            role="alert"
            className="mb-4 flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-xs leading-5 text-red-800"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              <span className="block font-medium">上一步没有完成，结果没有更新</span>
              <span className="mt-0.5 block">{error}</span>
            </span>
          </div>
        ) : null}
        {busy !== "idle" ? (
          <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 text-ink-muted">
            <Loader2 className="h-8 w-8 animate-spin text-moss" />
            <p className="text-sm">
              {busy === "extracting"
                ? "正在抽取事实，并回原文逐条定位证据…"
                : "正在写故事骨架 → 成篇 → 一致性核查…"}
            </p>
            <p className="max-w-sm text-center text-xs">
              首次加载本地 GGUF 可能需要 10–60 秒；高保真模式会用低温采样，速度略慢。
            </p>
          </div>
        ) : result ? (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Badge>{MODE_LABELS[result.mode]}</Badge>
              <Badge variant="secondary">
                保真度 {result.fidelity_used} · {FIDELITY_BAND_LABELS[result.fidelity_policy.band]}
              </Badge>
              <Badge variant="outline">建议年龄 {result.age_suggestion}</Badge>
              <span className={cn("rounded-full px-2.5 py-0.5 text-xs font-medium", scoreTone)}>
                核查 {result.fact_check.score}
              </span>
            </div>

            {result.generation.degraded ? (
              <p className="flex items-start gap-2 rounded-xl border border-amber-400/60 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                完整故事生成失败，当前正文由结构段落拼接而成，读起来可能不够连贯。
              </p>
            ) : null}

            <Tabs defaultValue="story">
              <TabsList className="flex flex-wrap">
                <TabsTrigger value="story">完整故事</TabsTrigger>
                <TabsTrigger value="structure">结构</TabsTrigger>
                <TabsTrigger value="mapping">角色映射</TabsTrigger>
                <TabsTrigger value="facts">抽取事实</TabsTrigger>
                <TabsTrigger value="check">保真核查</TabsTrigger>
              </TabsList>
              <TabsContent value="story">
                <article className="rounded-2xl bg-paper-deep/60 px-5 py-6 font-serif text-[17px] leading-8 text-ink">
                  {result.full_story.split("\n").map((paragraph, index) =>
                    paragraph.trim() ? (
                      <p key={index} className="mb-4 last:mb-0">
                        {paragraph}
                      </p>
                    ) : null,
                  )}
                </article>
              </TabsContent>
              <TabsContent value="structure" className="space-y-3">
                <Section title="开端" body={result.beginning} />
                <Section title="冲突" body={result.conflict} />
                <Section title="结局" body={result.resolution} />
                <Section title="寓意" body={result.moral} />
              </TabsContent>
              <TabsContent value="mapping">
                <CharacterMappingTable
                  items={result.character_mapping}
                  entities={result.extracted_facts.entities.map((entity) => entity.name)}
                />
              </TabsContent>
              <TabsContent value="facts">
                <FactsPanel facts={result.extracted_facts} />
              </TabsContent>
              <TabsContent value="check">
                <FidelityReport
                  policy={result.fidelity_policy}
                  report={result.fact_check}
                  generation={result.generation}
                />
              </TabsContent>
            </Tabs>
          </div>
        ) : facts ? (
          <div className="space-y-4">
            {article?.sourceUrl ? (
              <p className="text-xs text-muted-foreground">
                来源：
                <a className="underline" href={article.sourceUrl} target="_blank" rel="noreferrer">
                  {article.sourceUrl}
                </a>
              </p>
            ) : null}
            {extraction?.warnings.length ? (
              <ul className="space-y-1 rounded-xl border border-amber-400/50 bg-amber-50 px-3 py-2">
                {extraction.warnings.map((warning) => (
                  <li key={warning} className="flex gap-1.5 text-[11px] leading-5 text-amber-800">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    {warning}
                  </li>
                ))}
              </ul>
            ) : null}
            <FactsPanel facts={facts} />
          </div>
        ) : (
          <div className="flex min-h-[280px] items-center justify-center rounded-2xl border border-dashed border-border bg-paper-deep/40 px-6 text-center text-sm text-ink-muted">
            从左侧输入一篇新闻。系统会先抽出带原文证据的结构化事实，再按保真度生成故事。
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function Section({ title, body }: { title: string; body: string }) {
  return (
    <section className="rounded-xl border border-border bg-white/70 p-4">
      <h4 className="mb-2 font-serif text-base">{title}</h4>
      <p className="text-sm leading-7 text-ink">{body}</p>
    </section>
  );
}
