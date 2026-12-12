import { isElementNode } from "@openuidev/lang-core";

export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const presentItems = (value: unknown) => list(value).filter((item) => item != null);
export const elements = (value: unknown) => list(value).filter(isElementNode);
export const number = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
export const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value) && !isElementNode(value)) return { ...value };
  return {};
}

export function text(value: unknown, fallback = ""): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => text(item)).filter(Boolean).join(", ") || fallback;
  return fallback;
}

export function sliderValues(value: unknown, min: number): number[] {
  if (!list(value).length) return [min];
  return presentItems(value).map((item) => number(item, min));
}
