"use client";

import { BookOpen, Link2, Newspaper, Scale, Sparkles, Wand2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { buildFidelityPolicy } from "@/lib/fidelity";
import {
  AGE_HINT_LABELS,
  MODE_LABELS,
  NUMBER_POLICY_LABELS,
  NAMING_POLICY_LABELS,
  type AgeHint,
  type GenerationMode,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export type InputState = {
  source: "text" | "url";
  text: string;
  url: string;
  title: string;
  fidelity: number;
  mode: GenerationMode;
  ageHint: AgeHint;
  /** 机械核查始终开启；勾选后再额外调用一次模型做语义核查 */
  deepCheck: boolean;
};

export const DEFAULT_INPUT: InputState = {
  source: "text",
  text: "",
  url: "",
  title: "",
  fidelity: 85,
  mode: "fable",
  ageHint: "auto",
  deepCheck: false,
};

const SAMPLE_NEWS = `城市图书馆宣布，从下周一起延长周末开放时间至晚上 9 点，并新增 20 个儿童阅读座位。馆长表示，调整是为了方便放学后的家庭使用，不额外收费。部分居民担心夜间噪声，馆方承诺增加巡视。`;

type InputPanelProps = {
  value: InputState;
  onChange: (next: InputState) => void;
  busy: "idle" | "extracting" | "generating";
  canGenerate: boolean;
  onExtract: () => void;
  onGenerate: () => void;
  onConvertAll: () => void;
};

const MODE_META: Array<{
  id: GenerationMode;
  icon: typeof BookOpen;
  hint: string;
}> = [
  { id: "fairy_tale", icon: BookOpen, hint: "温柔画面，适合讲给孩子听" },
  { id: "fable", icon: Scale, hint: "角色对应现实，结尾点题" },
  { id: "humor_daily", icon: Newspaper, hint: "轻快段子，仍对齐事实" },
];

export function InputPanel({
  value,
  onChange,
  busy,
  canGenerate,
  onExtract,
  onGenerate,
  onConvertAll,
}: InputPanelProps) {
  const loading = busy !== "idle";
  // 保真度预览直接来自服务端同一份策略实现，避免界面说法与实际行为不一致
  const policy = buildFidelityPolicy(value.fidelity);

  return (
    <Card className="overflow-hidden">
      <CardHeader className="bg-gradient-to-br from-gold-soft/50 to-transparent">
        <CardTitle>输入新闻</CardTitle>
        <CardDescription>先抽关键事实，再按保真度写成童话、寓言或幽默日报。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <Tabs
          value={value.source}
          onValueChange={(source) => onChange({ ...value, source: source as InputState["source"] })}
        >
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="text">粘贴文本</TabsTrigger>
            <TabsTrigger value="url">新闻链接</TabsTrigger>
          </TabsList>
          <TabsContent value="text" className="space-y-3">
            <Textarea
              value={value.text}
              onChange={(event) => onChange({ ...value, text: event.target.value })}
              placeholder="把新闻正文粘贴到这里……"
              className="min-h-[180px]"
              disabled={loading}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onChange({ ...value, text: SAMPLE_NEWS, title: "图书馆延长开放" })}
              disabled={loading}
            >
              填入示例新闻
            </Button>
          </TabsContent>
          <TabsContent value="url" className="space-y-3">
            <div className="relative">
              <Link2 className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-ink-muted" />
              <Input
                value={value.url}
                onChange={(event) => onChange({ ...value, url: event.target.value })}
                placeholder="https://example.com/news/..."
                className="pl-9"
                disabled={loading}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              服务端用 Readability 抽取正文。遇到付费墙或反爬时，请改用粘贴文本。
            </p>
          </TabsContent>
        </Tabs>

        <div className="space-y-2">
          <Label htmlFor="title">可选标题</Label>
          <Input
            id="title"
            value={value.title}
            onChange={(event) => onChange({ ...value, title: event.target.value })}
            placeholder="不填则使用正文首行或页面标题"
            disabled={loading}
          />
        </div>

        <div className="space-y-3 rounded-xl border border-border bg-white/60 px-3 py-3">
          <div className="flex items-center justify-between gap-3">
            <Label>事实保真度 {value.fidelity}</Label>
            <Badge variant="secondary">{policy.ui.headline}</Badge>
          </div>
          <Slider
            value={[value.fidelity]}
            min={0}
            max={100}
            step={1}
            disabled={loading}
            onValueChange={([fidelity]) => onChange({ ...value, fidelity })}
          />
          <div className="flex justify-between text-[11px] text-ink-muted">
            <span>0 童话化</span>
            <span>50 寓言化</span>
            <span>90 高保真</span>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{policy.ui.body}</p>
          <div className="flex flex-wrap gap-1">
            {policy.ui.bullets.map((bullet) => (
              <span
                key={bullet}
                className="rounded-full border border-border/80 bg-paper-deep/60 px-2 py-0.5 text-[10px] leading-4 text-ink-muted"
              >
                {bullet}
              </span>
            ))}
          </div>
          <div className="grid gap-1 text-[10px] leading-4 text-ink-muted">
            <span>· {NUMBER_POLICY_LABELS[policy.numberPolicy]}</span>
            <span>· {NAMING_POLICY_LABELS[policy.namingPolicy]}</span>
            <span>· 采样温度 {policy.temperature.toFixed(2)}（越低越不容易自由发挥）</span>
          </div>
        </div>

        <div className="space-y-2">
          <Label>生成模式</Label>
          <div className="grid gap-2 sm:grid-cols-3">
            {MODE_META.map((item) => {
              const Icon = item.icon;
              const active = value.mode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={loading}
                  onClick={() => onChange({ ...value, mode: item.id })}
                  className={cn(
                    "rounded-xl border px-3 py-3 text-left transition-colors",
                    active ? "border-moss bg-moss/5" : "border-border bg-white/60 hover:bg-paper-deep",
                  )}
                >
                  <Icon className={cn("mb-2 h-4 w-4", active ? "text-moss" : "text-ink-muted")} />
                  <div className="text-sm font-medium">{MODE_LABELS[item.id]}</div>
                  <div className="mt-1 text-[11px] leading-4 text-ink-muted">{item.hint}</div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <Label>年龄建议</Label>
          <Select
            value={value.ageHint}
            onValueChange={(ageHint) => onChange({ ...value, ageHint: ageHint as AgeHint })}
            disabled={loading}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(AGE_HINT_LABELS) as AgeHint[]).map((key) => (
                <SelectItem key={key} value={key}>
                  {AGE_HINT_LABELS[key]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-border bg-white/60 px-3 py-2">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 accent-[#2f5d3a]"
            checked={value.deepCheck}
            disabled={loading}
            onChange={(event) => onChange({ ...value, deepCheck: event.target.checked })}
          />
          <span>
            <span className="block text-xs font-medium text-ink">额外做一次模型语义核查</span>
            <span className="mt-0.5 block text-[11px] leading-4 text-ink-muted">
              机械核查（数字/实体/事件/因果/文风）始终开启；勾选后多调用一次模型，能发现改写过的因果。
            </span>
          </span>
        </label>

        <div className="grid gap-2 sm:grid-cols-2">
          <Button type="button" variant="outline" onClick={onExtract} disabled={loading}>
            {busy === "extracting" ? "正在抽取事实…" : "1. 抽取关键事实"}
          </Button>
          <Button type="button" onClick={onGenerate} disabled={loading || !canGenerate}>
            <Wand2 />
            {busy === "generating" ? "正在写故事…" : "2. 生成故事"}
          </Button>
        </div>
        <Button type="button" variant="secondary" className="w-full" onClick={onConvertAll} disabled={loading}>
          <Sparkles />
          一键转换（先事实，后故事）
        </Button>
      </CardContent>
    </Card>
  );
}
