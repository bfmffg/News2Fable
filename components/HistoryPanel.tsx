"use client";

import { Clock3, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { MODE_LABELS, type HistoryItem } from "@/lib/types";
import { formatDateTime } from "@/lib/utils";

type HistoryPanelProps = {
  items: HistoryItem[];
  onRestore: (item: HistoryItem) => void;
  onDelete: (id: string) => void;
  onClear: () => void;
};

export function HistoryPanel({ items, onRestore, onDelete, onClear }: HistoryPanelProps) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="flex items-center gap-2 text-lg">
          <Clock3 className="h-4 w-4 text-moss" />
          本地历史
        </CardTitle>
        {items.length ? (
          <Button variant="ghost" size="sm" onClick={onClear}>
            清空
          </Button>
        ) : null}
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">生成成功后会自动保存在浏览器 localStorage，最多 20 条。</p>
        ) : (
          <ul className="space-y-2">
            {items.map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-3 rounded-xl border border-border bg-white/70 p-3">
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onRestore(item)}>
                  <div className="truncate font-medium">{item.title}</div>
                  <div className="mt-1 text-xs text-ink-muted">
                    {formatDateTime(item.createdAt)} · {MODE_LABELS[item.mode]} · 保真度 {item.fidelity}
                  </div>
                </button>
                <Button variant="ghost" size="icon" onClick={() => onDelete(item.id)} aria-label="删除">
                  <Trash2 className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
