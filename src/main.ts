import type { FigmaAPI } from "./figma-api";
import { evaluateProgram } from "./language";
import { FigmaRenderer } from "./renderer";
import type { Theme } from "./renderer/view";

interface RenderRequest {
  type: "render";
  source: string;
  theme: Theme;
}

function isRenderRequest(message: unknown): message is RenderRequest {
  return typeof message === "object" && message !== null &&
    "type" in message && message.type === "render" &&
    "source" in message && typeof message.source === "string" &&
    "theme" in message && (message.theme === "light" || message.theme === "dark");
}

const api: FigmaAPI = figma;
const pages = new Map<string, FigmaRenderer>();
figma.showUI(__html__, { width: 420, height: 460, themeColors: true });

figma.ui.onmessage = async (message: unknown) => {
  if (!isRenderRequest(message)) return;
  const report = (text: string, error = false) => figma.ui.postMessage({ type: "status", text, error });

  try {
    if (!message.source.trim()) {
      report("Paste an OpenUI Lang program.", true);
      return;
    }
    const { root, result, errors } = evaluateProgram(message.source);
    const issues = [...result.meta.errors, ...errors];
    const detail = issues[0]?.message;
    if (!root) {
      report(detail || "No component could be rendered. Try starting with root = Stack([...]).", true);
      return;
    }
    const page = figma.currentPage;
    let renderer = pages.get(page.id);
    if (!renderer) {
      renderer = new FigmaRenderer(api, page);
      pages.set(page.id, renderer);
    }
    const canvas = await renderer.render(root, { theme: message.theme });
    if (canvas && figma.currentPage.id === page.id) api.viewport.scrollAndZoomIntoView([canvas]);
    report(detail ? `Rendered with ${issues.length} issue${issues.length === 1 ? "" : "s"}. ${detail}` : "Rendered on the current page.", !!detail);
  } catch (error) {
    report(error instanceof Error ? error.message : "Unable to render the program.", true);
  }
};
