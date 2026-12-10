import type { ElementNode } from "@openuidev/lang-core";
import type { Theme } from "./renderer/view";

export interface EndpointSettings {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export const defaultSettings: EndpointSettings = {
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  apiKey: "",
};

export type PanelMessage =
  | { type: "get-settings" }
  | { type: "save-settings"; settings: EndpointSettings }
  | { type: "render"; source: string; theme: Theme }
  | { type: "stream-start"; id: number; theme: Theme }
  | { type: "stream-preview"; id: number; root: ElementNode }
  | { type: "stream-end"; id: number; source: string; outcome: "complete" | "cancelled" | "failed" };

export type PluginMessage =
  | { type: "settings"; settings: EndpointSettings; saved: boolean }
  | { type: "status"; text: string; error: boolean; id?: number };

export function isSettings(value: unknown): value is EndpointSettings {
  return typeof value === "object" && value !== null &&
    "baseUrl" in value && typeof value.baseUrl === "string" &&
    "model" in value && typeof value.model === "string" &&
    "apiKey" in value && typeof value.apiKey === "string";
}

export function isPanelMessage(value: unknown): value is PanelMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  const hasId = "id" in value && typeof value.id === "number" && Number.isSafeInteger(value.id);
  const hasTheme = "theme" in value && (value.theme === "light" || value.theme === "dark");
  const hasSource = "source" in value && typeof value.source === "string";
  switch (value.type) {
    case "get-settings": return true;
    case "save-settings": return "settings" in value && isSettings(value.settings);
    case "render": return hasSource && hasTheme;
    case "stream-start": return hasId && hasTheme;
    case "stream-preview":
      return hasId && "root" in value && typeof value.root === "object" && value.root !== null &&
        "type" in value.root && value.root.type === "element" &&
        "typeName" in value.root && typeof value.root.typeName === "string" &&
        "props" in value.root && typeof value.root.props === "object" && value.root.props !== null;
    case "stream-end":
      return hasId && hasSource && "outcome" in value &&
        (value.outcome === "complete" || value.outcome === "cancelled" || value.outcome === "failed");
    default: return false;
  }
}
