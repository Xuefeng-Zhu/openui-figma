import type { FigmaAPI, NativePage } from "./figma-api";
import { evaluateProgram } from "./language";
import { defaultSettings, isPanelMessage, isSettings, type PluginMessage } from "./protocol";
import { FigmaRenderer } from "./renderer";
import type { Theme } from "./renderer/view";

const api: FigmaAPI = figma;
const pages = new Map<string, FigmaRenderer>();
const settingsKey = "openui.endpoint.v1";
let stream: { id: number; page: NativePage; theme: Theme; showedPreview: boolean } | undefined;
let pending = Promise.resolve();

function post(message: PluginMessage) {
  figma.ui.postMessage(message);
}

function report(text: string, error = false, id?: number) {
  post({ type: "status", text, error, id });
}

function rendererFor(page: NativePage) {
  let renderer = pages.get(page.id);
  if (!renderer) {
    renderer = new FigmaRenderer(api, page);
    pages.set(page.id, renderer);
  }
  return renderer;
}

async function renderSource(page: NativePage, source: string, theme: Theme, id?: number, zoom = true, clearInvalid = false) {
  const { root, result, errors } = evaluateProgram(source);
  const issues = [...result.meta.errors, ...errors];
  const detail = issues[0]?.message;
  if (!root) {
    if (clearInvalid) await rendererFor(page).render(null);
    report(detail || "No component could be rendered. Try starting with root = Stack([...]).", true, id);
    return;
  }
  const canvas = await rendererFor(page).render(root, { theme });
  if (zoom && canvas && figma.currentPage.id === page.id) api.viewport.scrollAndZoomIntoView([canvas]);
  report(detail ? `Rendered with ${issues.length} issue${issues.length === 1 ? "" : "s"}. ${detail}` : "Rendered on the current page.", !!detail, id);
}

figma.showUI(__html__, { width: 420, height: 620, themeColors: true });

figma.ui.onmessage = (message: unknown) => {
  if (!isPanelMessage(message)) return;
  pending = pending.then(async () => {
    switch (message.type) {
      case "get-settings": {
        const saved: unknown = await figma.clientStorage.getAsync(settingsKey);
        post({ type: "settings", settings: isSettings(saved) ? saved : defaultSettings, saved: false });
        break;
      }
      case "save-settings": {
        await figma.clientStorage.setAsync(settingsKey, message.settings);
        post({ type: "settings", settings: message.settings, saved: true });
        break;
      }
      case "render":
        await renderSource(figma.currentPage, message.source, message.theme);
        break;
      case "stream-start":
        stream = { id: message.id, page: figma.currentPage, theme: message.theme, showedPreview: false };
        break;
      case "stream-preview": {
        if (!stream || stream.id !== message.id) break;
        const { page, theme } = stream;
        const canvas = await rendererFor(page).render(message.root, { theme, streaming: true });
        if (canvas && !stream.showedPreview && figma.currentPage.id === page.id) api.viewport.scrollAndZoomIntoView([canvas]);
        stream.showedPreview = true;
        break;
      }
      case "stream-end": {
        if (!stream || stream.id !== message.id) break;
        const { page, theme, showedPreview } = stream;
        stream = undefined;
        if (message.source.trim()) {
          await renderSource(page, message.source, theme, message.id, !showedPreview, showedPreview);
        } else if (message.outcome === "complete") {
          report("The endpoint returned no OpenUI program.", true, message.id);
        }
        break;
      }
    }
  }).catch((error: unknown) => {
    report(error instanceof Error ? error.message : "The plugin could not finish the request.", true,
      "id" in message ? message.id : undefined);
  });
  return pending;
};
