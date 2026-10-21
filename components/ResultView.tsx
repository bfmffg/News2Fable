"use client";

import { Copy, Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { CharacterMappingTable } from "@/components/CharacterMapping";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyText, downloadMarkdown, factsToMarkdown, fableToMarkdown } from "@/lib/export";
import { MODE_LABELS, type Article, type ExtractedFacts, type FableOutput } from "@/lib/types";

type ResultViewProps = {
  busy: "idle" | "extracting" | "generating";
  article: Article | null;
  facts: ExtractedFacts | null;
  result: FableOutput | null;
};

export function ResultView({ busy, article, facts, result }: ResultViewProps) {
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

  return (
    <Card className="min-h-[520px]">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle>{result?.title || article?.title || "生成结果"}</CardTitle>
          <CardDescription>
            {result
              ? "故事已按抽取事实生成，可复制或导出。"
              : facts
                ? "事实已抽出。确认无误后点击「生成故事」。"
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
        {busy !== "idle" ? (
          <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 text-ink-muted">
            <Loader2 className="h-8 w-8 animate-spin text-moss" />
            <p className="text-sm">
              {busy === "extracting" ? "正在提取正文并抽取关键事实…" : "正在根据事实编写结构化故事…"}
            </p>
            <p className="max-w-sm text-center text-xs">
              首次加载本地 GGUF 可能需要 10–60 秒，之后会走单例缓存。
            </p>
          </div>
        ) : result ? (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Badge>{MODE_LABELS[result.mode]}</Badge>
              <Badge variant="secondary">保真度 {result.fidelity_used}</Badge>
              <Badge variant="outline">建议年龄 {result.age_suggestion}</Badge>
            </div>
            <Tabs defaultValue="story">
              <TabsList className="flex flex-wrap">
                <TabsTrigger value="story">完整故事</TabsTrigger>
                <TabsTrigger value="structure">结构</TabsTrigger>
                <TabsTrigger value="mapping">角色映射</TabsTrigger>
                <TabsTrigger value="facts">抽取事实</TabsTrigger>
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
                <CharacterMappingTable items={result.character_mapping} />
              </TabsContent>
              <TabsContent value="facts">
                <FactsBlock facts={result.extracted_facts} />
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
            <FactsBlock facts={facts} />
          </div>
        ) : (
          <div className="flex min-h-[280px] items-center justify-center rounded-2xl border border-dashed border-border bg-paper-deep/40 px-6 text-center text-sm text-ink-muted">
            从左侧输入一篇新闻。系统会先抽出 JSON 事实，再生成 title / beginning / conflict / resolution / moral。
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

function FactsBlock({ facts }: { facts: ExtractedFacts }) {
  return (
    <pre className="overflow-x-auto whitespace-pre-wrap rounded-xl bg-ink px-4 py-3 text-xs leading-6 text-gold-soft">
      {factsToMarkdown(facts)}
    </pre>
  );
}
