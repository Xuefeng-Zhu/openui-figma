import { BuiltinActionType, type ActionEvent } from "@openuidev/lang-core";
import type { FigmaAPI, NativePage } from "./figma-api";
import { InteractiveProgram } from "./interactive-program";
import { defaultSettings, isPanelMessage, isSettings, type PluginMessage } from "./protocol";
import { FigmaRenderer } from "./renderer";
import type { Theme } from "./renderer/view";

interface Surface {
  renderer: FigmaRenderer;
  theme: Theme;
  program?: InteractiveProgram;
  view?: ReturnType<InteractiveProgram["render"]>;
  queued?: boolean;
}

const api: FigmaAPI = figma;
const pages = new Map<string, Surface>();
const settingsKey = "openui.endpoint.v1";
let stream: { id: number; page: NativePage; theme: Theme; showedPreview: boolean } | undefined;
let pending = Promise.resolve();
let nextSession = 0;
let selectionPage = figma.currentPage.id;
let lastAction: string | undefined;

function post(message: PluginMessage) {
  figma.ui.postMessage(message);
}

function report(text: string, error = false, id?: number) {
  post({ type: "status", text, error, id });
}

function enqueue(task: () => void | Promise<void>, id?: number) {
  pending = pending.then(task).catch((error: unknown) => {
    report(error instanceof Error ? error.message : "The plugin could not finish the request.", true, id);
  });
  return pending;
}

function surfaceFor(page: NativePage) {
  let surface = pages.get(page.id);
  if (!surface) {
    surface = { renderer: new FigmaRenderer(api, page), theme: "light" };
    pages.set(page.id, surface);
  }
  return surface;
}

function publishState() {
  const id = figma.currentPage.id;
  const surface = pages.get(id);
  const view = stream?.page.id === id ? undefined : surface?.view;
  post({
    type: "canvas-state", session: view ? surface?.program?.id ?? null : null,
    fields: view?.fields ?? [], state: view?.state ?? {},
  });
}

function handleAction(source: string, event: ActionEvent) {
  if (event.type === BuiltinActionType.ContinueConversation) {
    const text = event.humanFriendlyMessage.trim();
    if (text) post({ type: "to-assistant", action: { source, text, context: event.params.context, formState: event.formState } });
  } else if (event.type === BuiltinActionType.OpenUrl) {
    const url = event.params.url;
    if (typeof url === "string" && /^https?:\/\/[^\s/]+/i.test(url)) figma.openExternal(url);
    else report("OpenUrl requires an HTTP or HTTPS link.", true);
  }
}

async function redraw(page: NativePage, surface: Surface, program: InteractiveProgram) {
  if (surface.program !== program || stream?.page.id === page.id || page.removed) return;
  const previousError = surface.view?.errors[0]?.message;
  const view = program.render();
  await surface.renderer.render(view.root, { theme: surface.theme, actions: view.actions });
  surface.view = view;
  if (page.id === figma.currentPage.id) {
    const error = view.errors[0]?.message;
    if (error && error !== previousError) report(error, true);
    publishState();
  }
}

function scheduleUpdate(page: NativePage, surface: Surface, program: InteractiveProgram) {
  if (surface.queued || surface.program !== program) return;
  surface.queued = true;
  void enqueue(async () => {
    surface.queued = false;
    await redraw(page, surface, program);
  });
}

async function renderSource(page: NativePage, source: string, theme: Theme, id?: number, zoom = true, clearInvalid = false) {
  const surface = surfaceFor(page);
  const program = new InteractiveProgram(++nextSession, source, (event) => handleAction(source, event));
  program.mount(() => scheduleUpdate(page, surface, program));
  const view = program.render();
  const detail = view.errors[0]?.message;
  if (!view.root) {
    program.dispose();
    if (clearInvalid) {
      await surface.renderer.render(null);
      surface.program?.dispose();
      surface.program = undefined;
      surface.view = undefined;
    }
    if (page.id === figma.currentPage.id) publishState();
    report(detail || "No component could be rendered. Try starting with root = Stack([...]).", true, id);
    return;
  }
  let canvas;
  try {
    canvas = await surface.renderer.render(view.root, { theme, actions: view.actions });
  } catch (error) {
    program.dispose();
    throw error;
  }
  surface.program?.dispose();
  surface.program = program;
  surface.theme = theme;
  surface.view = view;
  if (figma.currentPage.id === page.id) {
    if (zoom && canvas) api.viewport.scrollAndZoomIntoView([canvas]);
    publishState();
  }
  scheduleUpdate(page, surface, program);
  const count = view.errors.length;
  report(detail ? `Rendered with ${count} issue${count === 1 ? "" : "s"}. ${detail}` : "Rendered on the current page.", !!detail, id);
}

figma.on("currentpagechange", () => {
  selectionPage = figma.currentPage.id;
  lastAction = undefined;
  publishState();
});

figma.on("selectionchange", () => {
  const page = figma.currentPage;
  if (selectionPage !== page.id) {
    selectionPage = page.id;
    lastAction = undefined;
    publishState();
    return;
  }
  const surface = pages.get(page.id);
  const selection = page.selection;
  let target: BaseNode | null = selection.length === 1 && surface && stream?.page.id !== page.id ? selection[0] : null;
  while (target && target.id !== page.id && !surface?.renderer.actionFor(target.id)) target = target.parent;
  const id = target && surface?.renderer.actionFor(target.id) ? target.id : undefined;
  if (lastAction === id) return;
  lastAction = id;
  const program = surface?.program;
  if (!id || !surface || !program) return;
  void enqueue(async () => {
    if (surface.program !== program || stream?.page.id === page.id || figma.currentPage.id !== page.id) return;
    await surface.renderer.actionFor(id)?.();
    await redraw(page, surface, program);
  });
});

figma.ui.onmessage = (message: unknown) => {
  if (!isPanelMessage(message)) return;
  return enqueue(async () => {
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
      case "edit-field": {
        const page = figma.currentPage;
        const surface = pages.get(page.id);
        if (surface?.program?.id === message.session && stream?.page.id !== page.id) {
          surface.program.edit(message.field, message.value);
          await redraw(page, surface, surface.program);
        }
        break;
      }
      case "stream-start":
        stream = { id: message.id, page: figma.currentPage, theme: message.theme, showedPreview: false };
        publishState();
        break;
      case "stream-preview": {
        if (!stream || stream.id !== message.id) break;
        const { page, theme } = stream;
        const canvas = await surfaceFor(page).renderer.render(message.root, { theme, streaming: true });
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
        } else {
          publishState();
          if (message.outcome === "complete") report("The endpoint returned no OpenUI program.", true, message.id);
        }
        break;
      }
    }
  }, "id" in message ? message.id : undefined);
};

figma.showUI(__html__, { width: 420, height: 620, themeColors: true });
