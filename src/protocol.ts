import type { ElementNode, OpenUIError, ToolSpec } from "@openuidev/lang-core";
import type { FigmaLibrarySpec } from "./figma-library";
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

export type FieldValue = string | boolean;

export interface PanelField {
  id: string;
  label: string;
  type: "text" | "email" | "password" | "number" | "url" | "textarea" | "date" | "select" | "checkbox";
  value: FieldValue;
  error?: string;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
}

export interface ToolActivity {
  id: string;
  kind: "Query" | "Mutation";
  status: "loading" | "error" | "success";
  error?: string;
}

export interface AssistantAction {
  source: string;
  text: string;
  context?: unknown;
  formState?: Record<string, unknown>;
  formName?: string;
}

export type RenderPlacement = "current" | "new-page" | "selection";

export type PanelMessage =
  | { type: "get-settings"; channel?: string }
  | { type: "image-result"; source: string; bytes: Uint8Array | null }
  | { type: "set-theme"; session: number; theme: Theme }
  | { type: "apply-patch"; session: number; source: string }
  | { type: "retry-tool"; session: number; statement: string }
  | { type: "edit-field"; session: number; field: string; value: FieldValue }
  | { type: "save-settings"; settings: EndpointSettings }
  | { type: "render"; source: string; theme: Theme; placement?: RenderPlacement }
  | { type: "canvas-command"; command: "clear" | "detach" }
  | { type: "stream-start"; id: number; theme: Theme; patchSession?: number }
  | { type: "stream-preview"; id: number; root: ElementNode | null; diagnostics?: OpenUIError[] }
  | { type: "stream-end"; id: number; source: string; outcome: "complete" | "cancelled" | "failed" };

export type PluginMessage =
  | { type: "library"; spec: FigmaLibrarySpec; tools: ToolSpec[] }
  | { type: "load-image"; source: string }
  | { type: "program-source"; source: string }
  | { type: "diagnostics"; errors: OpenUIError[] }
  | { type: "stream-finished"; id: number }
  | { type: "canvas-state"; session: number | null; state: Record<string, unknown>; source?: string; theme?: Theme; fields: PanelField[]; tools: ToolActivity[] }
  | { type: "to-assistant"; action: AssistantAction }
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
  const hasSession = "session" in value && typeof value.session === "number" && Number.isSafeInteger(value.session);
  const hasSource = "source" in value && typeof value.source === "string";
  switch (value.type) {
    case "get-settings": return !("channel" in value) || typeof value.channel === "string";
    case "image-result":
      return hasSource && "bytes" in value && (value.bytes === null ||
        (ArrayBuffer.isView(value.bytes) && Object.prototype.toString.call(value.bytes) === "[object Uint8Array]"));
    case "set-theme": return hasSession && hasTheme;
    case "apply-patch": return hasSession && hasSource;
    case "retry-tool": return hasSession && "statement" in value && typeof value.statement === "string";
    case "edit-field":
      return hasSession &&
        "field" in value && typeof value.field === "string" &&
        "value" in value && (typeof value.value === "string" || typeof value.value === "boolean");
    case "save-settings": return "settings" in value && isSettings(value.settings);
    case "render":
      return hasSource && hasTheme && (!("placement" in value) ||
        value.placement === "current" || value.placement === "new-page" || value.placement === "selection");
    case "canvas-command":
      return "command" in value && (value.command === "clear" || value.command === "detach");
    case "stream-start":
      return hasId && hasTheme && (!("patchSession" in value) ||
        (typeof value.patchSession === "number" && Number.isSafeInteger(value.patchSession)));
    case "stream-preview":
      return hasId && (!("diagnostics" in value) || Array.isArray(value.diagnostics)) &&
      "root" in value && (value.root === null || (typeof value.root === "object" &&
        "type" in value.root && value.root.type === "element" &&
        "typeName" in value.root && typeof value.root.typeName === "string" &&
        "props" in value.root && typeof value.root.props === "object" && value.root.props !== null));
    case "stream-end":
      return hasId && hasSource && "outcome" in value &&
        (value.outcome === "complete" || value.outcome === "cancelled" || value.outcome === "failed");
    default: return false;
  }
}
