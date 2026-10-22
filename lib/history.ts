import { HistoryItemSchema, type FableOutput, type HistoryItem } from "@/lib/types";

// v2：输出结构新增了 grounding / fidelity_policy / fact_check，
// 旧记录无法通过校验，直接换 key，避免用残缺数据渲染新界面。
const STORAGE_KEY = "news2fable.history.v2";
const MAX_ITEMS = 20;

export function loadHistory(): HistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => HistoryItemSchema.safeParse(item))
      .filter((item) => item.success)
      .map((item) => item.data);
  } catch {
    return [];
  }
}

export function saveHistoryItem(input: {
  result: FableOutput;
  sourcePreview: string;
}): HistoryItem[] {
  const nextItem: HistoryItem = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    title: input.result.title,
    mode: input.result.mode,
    fidelity: input.result.fidelity_used,
    sourcePreview: input.sourcePreview.slice(0, 120),
    result: input.result,
  };
  const items = [nextItem, ...loadHistory().filter((item) => item.title !== nextItem.title)].slice(0, MAX_ITEMS);
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  return items;
}

export function deleteHistoryItem(id: string): HistoryItem[] {
  const items = loadHistory().filter((item) => item.id !== id);
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  return items;
}

export function clearHistory(): HistoryItem[] {
  window.localStorage.removeItem(STORAGE_KEY);
  return [];
}
