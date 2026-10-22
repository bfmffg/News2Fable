"use client";

import {
  AlertTriangle,
  CheckCircle2,
  CircleSlash,
  Gauge,
  Hash,
  Thermometer,
  Tags,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  NUMBER_POLICY_LABELS,
  NAMING_POLICY_LABELS,
  type CheckStatus,
  type FactCheckReport,
  type FidelityPolicySnapshot,
  type GenerationMeta,
} from "@/lib/types";

/**
 * 难点 2 的可视化：让用户看到「保真度到底改变了什么」——
 * 不只是滑块数字，而是数字策略、命名策略、采样温度、覆盖率阈值，以及生成后的逐项核查。
 */
export function FidelityReport({
  policy,
  report,
  generation,
}: {
  policy: FidelityPolicySnapshot;
  report: FactCheckReport;
  generation?: GenerationMeta;
}) {
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-paper-deep/50 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-gold">
              保真度 {policy.fidelity} / 100
            </p>
            <h4 className="mt-1 font-serif text-base text-ink">{policy.label}</h4>
            <p className="mt-1 max-w-md text-xs leading-5 text-ink-muted">{policy.summary}</p>
          </div>
          <ScoreBadge score={report.score} level={report.level} />
        </div>

        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <Knob icon={Hash} label="数字策略" value={NUMBER_POLICY_LABELS[policy.number_policy]} />
          <Knob icon={Tags} label="命名策略" value={NAMING_POLICY_LABELS[policy.naming_policy]} />
          <Knob icon={Thermometer} label="采样温度" value={policy.temperature.toFixed(2)} />
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-muted">
          本次通过线：事件覆盖 ≥ {Math.round(policy.min_event_coverage * 100)}%、实体映射 ≥{" "}
          {Math.round(policy.min_mapping_coverage * 100)}%、核查总分 ≥ {policy.min_check_score}
        </p>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Gauge className="h-3.5 w-3.5 text-moss" />
          <h4 className="font-serif text-sm text-ink">生成后一致性核查</h4>
          <span className="text-[11px] text-ink-muted">（确定性检查，不依赖模型）</span>
        </div>
        <ul className="space-y-2">
          {report.checks.map((check) => (
            <li
              key={check.id}
              className={cn(
                "rounded-lg border px-3 py-2",
                check.status === "pass"
                  ? "border-border/70 bg-white/60"
                  : check.status === "warn"
                    ? "border-amber-400/50 bg-amber-50/70"
                    : "border-red-300 bg-red-50/70",
              )}
            >
              <div className="flex items-start gap-2">
                <StatusIcon status={check.status} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-ink">{check.label}</span>
                    <span className="text-[11px] text-ink-muted">{Math.round(check.ratio * 100)}%</span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-5 text-ink-muted">{check.detail}</p>
                  {check.missing.length > 0 ? (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {check.missing.slice(0, 6).map((item, index) => (
                        <span
                          key={`${item}-${index}`}
                          className="rounded border border-border/80 bg-white/70 px-1.5 py-0.5 text-[10px] leading-4 text-ink-muted"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </div>

      {report.judge.used ? (
        <div className="rounded-xl border border-border bg-white/70 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-ink">语义核查（模型判官）</span>
            <Badge variant="outline" className="text-[10px]">
              {report.judge.verdict} · {report.judge.score}
            </Badge>
          </div>
          {report.judge.issues.length > 0 ? (
            <ul className="mt-1 space-y-1">
              {report.judge.issues.map((issue, index) => (
                <li key={index} className="text-[11px] leading-5 text-ink-muted">
                  · {issue}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-[11px] text-ink-muted">没有发现关键事实冲突。</p>
          )}
        </div>
      ) : null}

      {generation ? (
        <div className="rounded-xl border border-dashed border-border px-3 py-2 text-[11px] leading-5 text-ink-muted">
          <p>
            生成链路：{generation.provider || "—"} · {generation.model || "—"} · 骨架{" "}
            {generation.structure_attempts} 次 · 故事 {generation.story_attempts} 次 ·{" "}
            {(generation.duration_ms / 1000).toFixed(1)}s
            {generation.regenerated ? " · 已按核查结果重写" : ""}
            {generation.degraded ? " · 已降级为结构拼接" : ""}
          </p>
          {generation.warnings.map((warning, index) => (
            <p key={index} className="mt-1 flex gap-1 text-amber-700">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              {warning}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Knob({ icon: Icon, label, value }: { icon: typeof Hash; label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border/70 bg-white/60 px-2.5 py-2">
      <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-ink-muted">
        <Icon className="h-3 w-3" />
        {label}
      </div>
      <p className="mt-0.5 text-xs font-medium text-ink">{value}</p>
    </div>
  );
}

function ScoreBadge({ score, level }: { score: number; level: CheckStatus }) {
  const style =
    level === "pass"
      ? "bg-moss text-white"
      : level === "warn"
        ? "bg-amber-500 text-white"
        : "bg-red-600 text-white";
  return (
    <div className={cn("flex items-baseline gap-1 rounded-xl px-3 py-2", style)}>
      <span className="font-serif text-2xl leading-none">{score}</span>
      <span className="text-[10px] opacity-80">/100</span>
    </div>
  );
}

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === "pass") return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-moss" />;
  if (status === "warn") return <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />;
  return <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />;
}

export function SkippedJudge() {
  return (
    <p className="flex items-center gap-1 text-[11px] text-ink-muted">
      <CircleSlash className="h-3 w-3" />
      本次未启用模型判官核查
    </p>
  );
}
