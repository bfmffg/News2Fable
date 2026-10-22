"use client";

import {
  ArrowRight,
  Clock3,
  GitBranch,
  Hash,
  HelpCircle,
  MessagesSquare,
  Quote,
  ShieldAlert,
  ShieldCheck,
  Users,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { ENTITY_TYPE_LABELS, type ExtractedFacts } from "@/lib/types";

/**
 * 难点 1 的验收界面：把抽取到的事实单独摊开，每条都带原文引文与定位结果，
 * 用户不用读故事就能先判断「模型有没有抄错」。
 */
export function FactsPanel({ facts }: { facts: ExtractedFacts }) {
  const { grounding } = facts;
  const coveragePct = Math.round(grounding.coverage * 100);
  const healthy = grounding.coverage >= 0.7;

  const empty: string[] = [];
  if (facts.timeline.length === 0) empty.push("时间线");
  if (facts.numbers.length === 0) empty.push("数字");
  if (facts.causal_links.length === 0) empty.push("因果");
  if (facts.disputes.length === 0) empty.push("争议点");

  return (
    <div className="space-y-4">
      <div
        className={cn(
          "rounded-xl border px-3 py-3",
          healthy ? "border-moss/30 bg-moss/5" : "border-amber-400/50 bg-amber-50",
        )}
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="flex items-center gap-1.5 font-medium text-ink">
            {healthy ? (
              <ShieldCheck className="h-4 w-4 text-moss" />
            ) : (
              <ShieldAlert className="h-4 w-4 text-amber-600" />
            )}
            原文证据定位 {grounding.verified}/{grounding.total}
          </span>
          <span className={cn("font-serif text-sm", healthy ? "text-moss" : "text-amber-700")}>
            {coveragePct}%
          </span>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border">
          <div
            className={cn("h-full rounded-full", healthy ? "bg-moss" : "bg-amber-500")}
            style={{ width: `${Math.max(2, coveragePct)}%` }}
          />
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-muted">
          每条事实的引文都会回到原文逐字比对。标黄的条目定位不到，说明模型可能改写了原文，请重点核对。
        </p>
        {grounding.warnings.length > 0 ? (
          <ul className="mt-2 space-y-1">
            {grounding.warnings.map((warning) => (
              <li key={warning} className="flex gap-1.5 text-[11px] leading-5 text-amber-700">
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-amber-500" />
                {warning}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <section className="rounded-xl border border-border bg-white/70 p-4">
        <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-gold">核心事件</p>
        <h4 className="mt-1 font-serif text-base leading-7 text-ink">{facts.headline || "（无标题）"}</h4>
        <p className="mt-2 text-sm leading-7 text-ink">{facts.core_event || "（模型没有给出核心事件）"}</p>
      </section>

      {facts.entities.length > 0 ? (
        <Section icon={Users} title="关键实体" count={facts.entities.length}>
          <div className="grid gap-2 sm:grid-cols-2">
            {facts.entities.map((entity) => (
              <div key={entity.id} className="rounded-lg border border-border/80 bg-white/60 px-3 py-2">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-medium text-ink">{entity.name}</span>
                  <span className="flex items-center gap-1">
                    <Badge variant="outline" className="border-border/80 text-[10px] text-ink-muted">
                      {ENTITY_TYPE_LABELS[entity.type]}
                    </Badge>
                    <VerifiedMark verified={entity.verified} />
                  </span>
                </div>
                {entity.role ? <p className="mt-1 text-xs leading-5 text-ink-muted">{entity.role}</p> : null}
                <Evidence text={entity.evidence} verified={entity.verified} />
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {facts.timeline.length > 0 ? (
        <Section icon={Clock3} title="时间线" count={facts.timeline.length}>
          <ol className="space-y-2">
            {facts.timeline.map((item) => (
              <li key={item.id} className="flex gap-2 rounded-lg border border-border/80 bg-white/60 px-3 py-2">
                <span className="mt-0.5 w-16 shrink-0 text-[11px] leading-5 text-gold">
                  {item.time || "时间未注明"}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-xs leading-5 text-ink">{item.event}</p>
                    <VerifiedMark verified={item.verified} />
                  </div>
                  <Evidence text={item.evidence} verified={item.verified} />
                </div>
              </li>
            ))}
          </ol>
        </Section>
      ) : null}

      {facts.numbers.length > 0 ? (
        <Section icon={Hash} title="重要数字 / 时间" count={facts.numbers.length}>
          <div className="overflow-x-auto rounded-lg border border-border/80">
            <table className="w-full min-w-[360px] text-left text-xs">
              <thead className="bg-paper-deep/70 text-ink-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">数值</th>
                  <th className="px-3 py-2 font-medium">含义</th>
                  <th className="px-3 py-2 font-medium">原文</th>
                </tr>
              </thead>
              <tbody>
                {facts.numbers.map((item) => (
                  <tr key={item.id} className="border-t border-border/70 bg-white/60">
                    <td className="whitespace-nowrap px-3 py-2 font-serif text-sm text-ink">
                      {item.value}
                      {item.unit}
                    </td>
                    <td className="px-3 py-2 text-ink-muted">{item.meaning || "—"}</td>
                    <td className="px-3 py-2 text-ink-muted">
                      <div className="flex items-start gap-1">
                        <VerifiedMark verified={item.verified} />
                        <span className="line-clamp-2">{item.evidence || "（无）"}</span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}

      {facts.causal_links.length > 0 ? (
        <Section icon={GitBranch} title="因果关系" count={facts.causal_links.length}>
          <ul className="space-y-2">
            {facts.causal_links.map((item) => (
              <li key={item.id} className="rounded-lg border border-border/80 bg-white/60 px-3 py-2">
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink">
                  <span>{item.cause}</span>
                  <ArrowRight className="h-3 w-3 text-gold" />
                  <span className="font-medium">{item.effect}</span>
                  <VerifiedMark verified={item.verified} />
                </div>
                <Evidence text={item.evidence} verified={item.verified} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {facts.disputes.length > 0 ? (
        <Section icon={MessagesSquare} title="争议点" count={facts.disputes.length}>
          <ul className="space-y-2">
            {facts.disputes.map((item) => (
              <li key={item.id} className="rounded-lg border border-border/80 bg-white/60 px-3 py-2">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs font-medium text-ink">{item.topic}</p>
                  <VerifiedMark verified={item.verified} />
                </div>
                <ul className="mt-1 space-y-1">
                  {item.positions.length > 0 ? (
                    item.positions.map((position, index) => (
                      <li key={index} className="flex gap-1.5 text-xs leading-5 text-ink-muted">
                        <span className="text-gold">{index + 1}.</span>
                        {position}
                      </li>
                    ))
                  ) : (
                    <li className="text-xs text-ink-muted">（原文只呈现了一方，未列出立场）</li>
                  )}
                </ul>
                <Evidence text={item.evidence} verified={item.verified} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {facts.uncertain.length > 0 ? (
        <Section icon={HelpCircle} title="待确认 / 原文含糊" count={facts.uncertain.length}>
          <div className="flex flex-wrap gap-1.5">
            {facts.uncertain.map((item, index) => (
              <span
                key={`${item}-${index}`}
                className="rounded-full border border-dashed border-border px-2.5 py-1 text-[11px] leading-4 text-ink-muted"
              >
                {item}
              </span>
            ))}
          </div>
        </Section>
      ) : null}

      {empty.length > 0 ? (
        <p className="text-[11px] leading-5 text-ink-muted">
          原文未明确给出：{empty.join("、")}。对应区块已留空，而不是让模型补写。
        </p>
      ) : null}
    </div>
  );
}

function Section({
  icon: Icon,
  title,
  count,
  children,
}: {
  icon: typeof Users;
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <Icon className="h-3.5 w-3.5 text-moss" />
        <h4 className="font-serif text-sm text-ink">{title}</h4>
        <span className="text-[11px] text-ink-muted">{count}</span>
      </div>
      {children}
    </section>
  );
}

function VerifiedMark({ verified }: { verified: boolean }) {
  return verified ? (
    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-moss" aria-label="原文可核对" />
  ) : (
    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-label="未在原文定位" />
  );
}

function Evidence({ text, verified }: { text: string; verified: boolean }) {
  if (!text) {
    return <p className="mt-1 text-[11px] leading-5 text-ink-muted/70">（没有提供原文引文）</p>;
  }
  return (
    <p
      className={cn(
        "mt-1 flex gap-1.5 text-[11px] leading-5",
        verified ? "text-ink-muted" : "text-amber-700",
      )}
    >
      <Quote className="mt-0.5 h-3 w-3 shrink-0" />
      <span>{text}</span>
    </p>
  );
}
