import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trim()}\n\n[正文已截断，仅保留前 ${maxChars} 字]`;
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function fidelityBand(fidelity: number): "high" | "medium" | "playful" {
  if (fidelity >= 90) return "high";
  if (fidelity >= 50) return "medium";
  return "playful";
}

export function suggestAge(mode: "fairy_tale" | "fable" | "humor_daily", fidelity: number): string {
  if (mode === "humor_daily") return "12岁以上";
  if (fidelity >= 90) return "10–14岁（时事讲解）";
  if (mode === "fairy_tale") return "6–10岁";
  return "7–12岁";
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
