"use client";

import type { CharacterMapping } from "@/lib/types";

export function CharacterMappingTable({ items }: { items: CharacterMapping[] }) {
  if (!items.length) {
    return <p className="text-sm text-muted-foreground">这次没有单独列出角色映射。</p>;
  }

  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full min-w-[420px] text-left text-sm">
        <thead className="bg-paper-deep text-ink-muted">
          <tr>
            <th className="px-3 py-2 font-medium">真实实体</th>
            <th className="px-3 py-2 font-medium">童话角色</th>
            <th className="px-3 py-2 font-medium">说明</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={`${item.real_entity}-${index}`} className="border-t border-border/70">
              <td className="px-3 py-2 font-medium">{item.real_entity}</td>
              <td className="px-3 py-2 text-moss">{item.fable_role}</td>
              <td className="px-3 py-2 text-ink-muted">{item.description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
