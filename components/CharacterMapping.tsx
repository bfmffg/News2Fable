"use client";

import { AlertTriangle, ArrowRight, Link2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { RELATION_BASIS_LABELS, type CharacterMapping } from "@/lib/types";
import { normalizeForMatch } from "@/lib/grounding";

/**
 * 难点 3 的可视化：映射不是「换名字」，而是权力/利益/行为关系的同构。
 * 因此表格里必须能看到依据、位置、利益与理由，并标出漏映射的实体。
 */
export function CharacterMappingTable({
  items,
  entities,
}: {
  items: CharacterMapping[];
  entities?: string[];
}) {
  const missing = (entities ?? []).filter((name) => {
    const target = normalizeForMatch(name);
    return !items.some((item) => {
      const real = normalizeForMatch(item.real_entity);
      return real.length > 0 && (real.includes(target) || target.includes(real));
    });
  });

  if (!items.length) {
    return <p className="text-sm text-muted-foreground">这次没有单独列出角色映射。</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
        <span className="flex items-center gap-1.5">
          <Link2 className="h-3.5 w-3.5 text-moss" />
          已映射 {items.length} 个角色
          {entities?.length ? ` · 覆盖 ${entities.length - missing.length}/${entities.length} 个关键实体` : ""}
        </span>
        {missing.length > 0 ? (
          <span className="flex items-center gap-1 text-amber-700">
            <AlertTriangle className="h-3 w-3" />
            未映射：{missing.slice(0, 4).join("、")}
          </span>
        ) : null}
      </div>

      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full min-w-[560px] text-left text-sm">
          <thead className="bg-paper-deep text-[11px] uppercase tracking-wider text-ink-muted">
            <tr>
              <th className="px-3 py-2 font-medium">真实实体</th>
              <th className="px-3 py-2 font-medium">故事角色</th>
              <th className="px-3 py-2 font-medium">映射依据</th>
              <th className="px-3 py-2 font-medium">映射理由</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr key={`${item.real_entity}-${index}`} className="border-t border-border/70 align-top">
                <td className="px-3 py-2">
                  <div className="font-medium text-ink">{item.real_entity}</div>
                  {item.power_position || item.interest ? (
                    <div className="mt-1 space-y-0.5 text-[11px] leading-4 text-ink-muted">
                      {item.power_position ? <p>位置：{item.power_position}</p> : null}
                      {item.interest ? <p>利益：{item.interest}</p> : null}
                    </div>
                  ) : null}
                </td>
                <td className="px-3 py-2">
                  <span className="flex items-center gap-1 text-moss">
                    <ArrowRight className="h-3 w-3" />
                    {item.fable_role}
                  </span>
                </td>
                <td className="px-3 py-2">
                  <Badge variant="secondary" className="whitespace-nowrap text-[10px]">
                    {RELATION_BASIS_LABELS[item.relation_basis]}
                  </Badge>
                </td>
                <td className="px-3 py-2 text-xs leading-5 text-ink-muted">{item.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
