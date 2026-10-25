"use client";

import { useState } from "react";
import {
  BookOpen,
  ChevronDown,
  Link2,
  Newspaper,
  Scale,
  Settings2,
  Sparkles,
  Wand2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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

/**
 * 布局改造（只动界面，不动流程）：
 *   1. 保真度 / 模式 / 年龄 / 深度核查收进「高级设置」，默认折叠，折叠时用一行摘要显示当前配置；
 *   2. 三个动作按钮移到卡片外的吸底操作条，滚动时始终可见，不用再往下拉；
 *   3. 输入区、标题、间距整体压缩，一屏内能完成「填新闻 → 点按钮」。
 */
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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // 保真度预览直接来自服务端同一份策略实现，避免界面说法与实际行为不一致
  const policy = buildFidelityPolicy(value.fidelity);

  const summary = [
    `保真度 ${value.fidelity}`,
    MODE_LABELS[value.mode].replace("模式", ""),
    AGE_HINT_LABELS[value.ageHint],
    value.deepCheck ? "含语义核查" : "机械核查",
  ];

  return (
    <div className="flex flex-col gap-3">
      <Card className="overflow-hidden">
        <CardHeader className="bg-gradient-to-br from-gold-soft/50 to-transparent py-3">
          <CardTitle className="text-sm">输入新闻</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 pt-3">
          <Tabs
            value={value.source}
            onValueChange={(source) => onChange({ ...value, source: source as InputState["source"] })}
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="text">粘贴文本</TabsTrigger>
              <TabsTrigger value="url">新闻链接</TabsTrigger>
            </TabsList>
            <TabsContent value="text" className="space-y-2">
              <Textarea
                value={value.text}
                onChange={(event) => onChange({ ...value, text: event.target.value })}
                placeholder="把新闻正文粘贴到这里……"
                className="min-h-[100px] resize-y"
                disabled={loading}
              />
              <div className="flex items-center justify-between">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => onChange({ ...value, text: SAMPLE_NEWS, title: "图书馆延长开放" })}
                  disabled={loading}
                >
                  填入示例新闻
                </Button>
                <span className="text-[11px] text-ink-muted">{value.text.length} 字</span>
              </div>
            </TabsContent>
            <TabsContent value="url" className="space-y-2">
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
              <p className="text-[11px] leading-5 text-muted-foreground">
                服务端用 Readability 抽取正文。境外站点常被 DNS 拦截或要求代理，抓不到时请直接把正文粘贴到「粘贴文本」。
              </p>
            </TabsContent>
          </Tabs>

          <div className="space-y-1.5">
            <Label htmlFor="title" className="text-xs text-ink-muted">
              可选标题
            </Label>
            <Input
              id="title"
              value={value.title}
              onChange={(event) => onChange({ ...value, title: event.target.value })}
              placeholder="不填则使用正文首行或页面标题"
              className="h-9"
              disabled={loading}
            />
          </div>

          {/* 高级设置：折叠后只留一行摘要，把主流程顶上来 */}
          <div className="rounded-xl border border-border bg-white/60">
            <button
              type="button"
              onClick={() => setAdvancedOpen((open) => !open)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left"
              aria-expanded={advancedOpen}
            >
              <Settings2 className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
              <span className="text-xs font-medium text-ink">高级设置</span>
              <span className="ml-1 flex min-w-0 flex-1 flex-wrap gap-1">
                {summary.map((item) => (
                  <span
                    key={item}
                    className="rounded-full border border-border/80 bg-paper-deep/60 px-1.5 py-0.5 text-[10px] leading-4 text-ink-muted"
                  >
                    {item}
                  </span>
                ))}
              </span>
              <ChevronDown
                className={cn(
                  "h-4 w-4 shrink-0 text-ink-muted transition-transform",
                  advancedOpen && "rotate-180",
                )}
              />
            </button>

            {advancedOpen ? (
              <div className="space-y-4 border-t border-border/70 px-3 py-3">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <Label className="text-xs">事实保真度 {value.fidelity}</Label>
                    <Badge variant="secondary" className="text-[10px]">
                      {policy.ui.headline}
                    </Badge>
                  </div>
                  <Slider
                    value={[value.fidelity]}
                    min={0}
                    max={100}
                    step={1}
                    disabled={loading}
                    onValueChange={([fidelity]) => onChange({ ...value, fidelity })}
                  />
                  <div className="flex justify-between text-[10px] text-ink-muted">
                    <span>0 童话化</span>
                    <span>50 寓言化</span>
                    <span>90 高保真</span>
                  </div>
                  <p className="text-[11px] leading-5 text-muted-foreground">{policy.ui.body}</p>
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
                  <div className="grid gap-0.5 text-[10px] leading-4 text-ink-muted">
                    <span>· {NUMBER_POLICY_LABELS[policy.numberPolicy]}</span>
                    <span>· {NAMING_POLICY_LABELS[policy.namingPolicy]}</span>
                    <span>· 采样温度 {policy.temperature.toFixed(2)}（越低越不容易自由发挥）</span>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs">生成模式</Label>
                  <div className="grid grid-cols-3 gap-2">
                    {MODE_META.map((item) => {
                      const Icon = item.icon;
                      const active = value.mode === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={loading}
                          onClick={() => onChange({ ...value, mode: item.id })}
                          title={item.hint}
                          className={cn(
                            "rounded-lg border px-2 py-2 text-left transition-colors",
                            active ? "border-moss bg-moss/5" : "border-border bg-white/60 hover:bg-paper-deep",
                          )}
                        >
                          <Icon className={cn("h-3.5 w-3.5", active ? "text-moss" : "text-ink-muted")} />
                          <div className="mt-1 text-xs font-medium leading-4">{MODE_LABELS[item.id]}</div>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[10px] leading-4 text-ink-muted">
                    {MODE_META.find((item) => item.id === value.mode)?.hint}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs">年龄建议</Label>
                  <Select
                    value={value.ageHint}
                    onValueChange={(ageHint) => onChange({ ...value, ageHint: ageHint as AgeHint })}
                    disabled={loading}
                  >
                    <SelectTrigger className="h-9">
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

                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-3.5 w-3.5 accent-[#2f5d3a]"
                    checked={value.deepCheck}
                    disabled={loading}
                    onChange={(event) => onChange({ ...value, deepCheck: event.target.checked })}
                  />
                  <span>
                    <span className="block text-[11px] font-medium text-ink">额外做一次模型语义核查</span>
                    <span className="mt-0.5 block text-[10px] leading-4 text-ink-muted">
                      机械核查始终开启；勾选后多调用一次模型，能发现改写过的因果。
                    </span>
                  </span>
                </label>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {/* 吸底操作条：压缩成一行，矮屏也不至于盖住输入框 */}
      <div className="sticky bottom-2 z-20 grid grid-cols-3 gap-2 rounded-xl border border-border bg-paper/95 p-2 shadow-paper backdrop-blur">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onExtract}
          disabled={loading}
          className="h-9 px-1 text-xs"
          title="只做第一步：把正文抽成带原文证据的结构化事实"
        >
          {busy === "extracting" ? "抽取中…" : "抽取事实"}
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={onGenerate}
          disabled={loading || !canGenerate}
          className="h-9 px-1 text-xs"
          title={canGenerate ? "基于已抽取的事实生成故事" : "请先抽取事实，或直接点「一键转换」"}
        >
          <Wand2 className="h-3.5 w-3.5" />
          {busy === "generating" ? "写作中…" : "生成故事"}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-9 px-1 text-xs"
          onClick={onConvertAll}
          disabled={loading}
          title="先抽取事实，再直接生成故事"
        >
          <Sparkles className="h-3.5 w-3.5" />
          一键转换
        </Button>
      </div>
    </div>
  );
}
