import { BuiltinActionType, type ActionEvent, type OpenUIError } from "@openuidev/lang-core";
import { canvasKey, findCanvas, selectionOrigin, stripPluginData } from "./canvas-commands";
import type { FigmaAPI, NativePage } from "./figma-api";
import { InteractiveProgram } from "./interactive-program";
import { pluginLibrary } from "./plugin-config";
import { defaultSettings, isPanelMessage, isSettings, type PluginMessage, type RenderPlacement } from "./protocol";
import { FigmaRenderer } from "./renderer";
import { ImageFills } from "./renderer/images";
import type { Activation, Theme } from "./renderer/view";

interface Surface {
  renderer: FigmaRenderer;
  theme: Theme;
  program?: InteractiveProgram;
  view?: ReturnType<InteractiveProgram["render"]>;
  queued?: boolean;
  rejectedDiagnostics?: OpenUIError[];
}

const api: FigmaAPI = figma;
const images = new ImageFills(api, (source) => post({ type: "load-image", source }));
const pages = new Map<string, Surface>();
const settingsKey = "openui.endpoint.v1";
let stream: { id: number; page: NativePage; theme: Theme; patchSession?: number; showedPreview: boolean; diagnostics: OpenUIError[] } | undefined;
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
    surface = { renderer: new FigmaRenderer(api, page, pluginLibrary, images), theme: "light" };
    pages.set(page.id, surface);
  }
  return surface;
}

function publishState() {
  const id = figma.currentPage.id;
  const surface = pages.get(id);
  const view = stream?.page.id === id ? undefined : surface?.view;
  post({ type: "diagnostics", errors: stream?.page.id === id ? stream.diagnostics : surface?.rejectedDiagnostics ?? surface?.view?.errors ?? [] });
  post({
    type: "canvas-state", session: view ? surface?.program?.id ?? null : null,
    fields: view?.fields ?? [], state: view?.state ?? {}, tools: view?.tools ?? [],
    source: view ? surface?.program?.source : undefined,
    theme: view ? surface?.theme : undefined,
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
  } else {
    const handler = pluginLibrary.handlerFor(event.type);
    if (handler) {
      void Promise.resolve().then(() => handler(event)).catch((error: unknown) =>
        report(error instanceof Error ? error.message : `Action "${event.type}" failed.`, true));
    }
  }
}

async function redraw(page: NativePage, surface: Surface, program: InteractiveProgram) {
  if (surface.program !== program || stream?.page.id === page.id || page.removed) return;
  const view = program.render();
  const canvas = await surface.renderer.render(view.root, renderOptions(surface.theme, program, view));
  if (canvas && canvas.getPluginData(canvasKey) !== "1") canvas.setPluginData(canvasKey, "1");
  const previousError = surface.view?.errors[0]?.message;
  surface.view = view;
  if (page.id === figma.currentPage.id) {
    const error = view.errors[0]?.message;
    if (error !== previousError) report(error ?? "Canvas updated.", !!error);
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

function renderOptions(theme: Theme, program: InteractiveProgram, view: ReturnType<InteractiveProgram["render"]>) {
  return {
    theme, actions: view.actions, fieldErrors: view.fieldErrors, tools: view.tools,
    retryTool: (statement: string) => program.retryTool(statement),
    onError: (error: OpenUIError) => { view.errors = [...view.errors, error]; },
  };
}

async function activate(page: NativePage, surface: Surface, program: InteractiveProgram, action?: Activation) {
  if (!action) return;
  // A pending tool must leave the queue available to paint loading status and accept panel events.
  const completion = action();
  if (completion) {
    void completion.catch((error: unknown) => {
      if (surface.program === program && figma.currentPage.id === page.id && !stream) {
        report(error instanceof Error ? error.message : "The action failed.", true);
      }
    }).finally(() => scheduleUpdate(page, surface, program));
  }
  await redraw(page, surface, program);
}

interface RenderRequest {
  placement?: RenderPlacement;
  id?: number;
  showedPreview?: boolean;
}

async function renderSource(page: NativePage, source: string, theme: Theme, request: RenderRequest = {}) {
  const { placement, id, showedPreview } = request;
  const origin = placement === "selection" ? selectionOrigin(figma.currentPage.selection) : undefined;
  if (placement === "selection" && !origin) {
    report("Select a layer before rendering at the selection.", true);
    return;
  }

  let surface: Surface | undefined;
  const program = new InteractiveProgram(++nextSession, source, (event, currentSource) => handleAction(currentSource, event), pluginLibrary);
  program.mount(() => { if (surface) scheduleUpdate(page, surface, program); });
  const view = program.render();
  if (!view.root && !view.waitingForRoot) {
    program.dispose();
    if (showedPreview) {
      const existing = pages.get(page.id);
      if (existing?.program) await redraw(page, existing, existing.program);
      else await existing?.renderer.render(null);
    }
    surfaceFor(page).rejectedDiagnostics = view.errors;
    if (page.id === figma.currentPage.id) publishState();
    report(view.errors[0]?.message || "No component could be rendered. Try starting with root = Stack([...]).", true, id);
    return;
  }

  const newPage = placement === "new-page";
  if (newPage) {
    page = api.createPage();
    page.name = "OpenUI";
  }
  surface = surfaceFor(page);
  let canvas;
  try {
    canvas = await surface.renderer.render(view.root, renderOptions(theme, program, view));
    if (canvas) {
      canvas.setPluginData(canvasKey, "1");
      if (origin) {
        canvas.x = origin.x;
        canvas.y = origin.y;
      }
    }
    if (newPage) await api.setCurrentPageAsync(page);
  } catch (error) {
    program.dispose();
    if (newPage) {
      pages.delete(page.id);
      page.remove();
    }
    throw error;
  }

  surface.program?.dispose();
  surface.program = program;
  surface.theme = theme;
  surface.rejectedDiagnostics = undefined;
  surface.view = view;
  if (figma.currentPage.id === page.id) {
    if (canvas) api.viewport.scrollAndZoomIntoView([canvas]);
    publishState();
  }
  scheduleUpdate(page, surface, program);
  const count = view.errors.length;
  const detail = view.errors[0]?.message;
  const success = newPage ? "Rendered on a new OpenUI page." :
    origin ? "Rendered at the selection." : "Rendered on the current page.";
  report(detail ? `Rendered with ${count} issue${count === 1 ? "" : "s"}. ${detail}` : success, !!detail, id);
}

async function applyPatch(page: NativePage, session: number, source: string, id?: number) {
  const surface = pages.get(page.id);
  const program = surface?.program;
  if (!surface || program?.id !== session) {
    if (id !== undefined && figma.currentPage.id === page.id) publishState();
    report("Render a program on this page before applying a patch.", true, id);
    return;
  }
  const result = program.applyPatch(source);
  if (result.status === "rejected") {
    surface.rejectedDiagnostics = result.errors;
    if (id !== undefined) await redraw(page, surface, program);
    else if (figma.currentPage.id === page.id) publishState();
    report(result.errors[0]?.message ?? "The patch leaves no component to render.", true, id);
    return;
  }
  if (result.status === "unchanged") {
    if (id !== undefined) await redraw(page, surface, program);
    report("The patch contains no changes to apply.", false, id);
    return;
  }
  surface.rejectedDiagnostics = undefined;
  await redraw(page, surface, program);
  if (page.id === figma.currentPage.id) post({ type: "program-source", source: program.source });
  const issues = surface.view?.errors.filter(({ source }) => source === "parser" || source === "runtime").length ?? 0;
  report(issues ? `Applied patch with ${issues} issue${issues === 1 ? "" : "s"}.` : "Patch applied.", !!issues, id);
}

async function resumeSurface(page: NativePage) {
  const surface = pages.get(page.id);
  if (surface?.program) await redraw(page, surface, surface.program);
  else if (figma.currentPage.id === page.id) publishState();
}

function canvasCommand(command: "clear" | "detach") {
  const page = figma.currentPage;
  const surface = pages.get(page.id);
  const currentId = surface?.renderer.canvas?.id;
  const canvas = findCanvas(page, currentId);
  if (!canvas) {
    report("No OpenUI canvas found on this page.", true);
    return;
  }
  const isCurrent = canvas.id === currentId;
  if (command === "clear") canvas.remove();
  else stripPluginData(canvas);
  if (isCurrent) {
    surface?.program?.dispose();
    pages.delete(page.id);
    lastAction = undefined;
  }
  publishState();
  report(command === "clear" ? "OpenUI canvas cleared." : "OpenUI canvas detached.");
}

function actionTarget(page: PageNode): string | undefined {
  const renderer = pages.get(page.id)?.renderer;
  if (!renderer || page.selection.length !== 1 || stream?.page.id === page.id) return;
  for (let node: BaseNode | null = page.selection[0]; node && node !== page; node = node.parent) {
    if (renderer.actionFor(node.id)) return node.id;
  }
}

figma.on("currentpagechange", () => {
  const page = figma.currentPage;
  selectionPage = page.id;
  lastAction = actionTarget(page);
  publishState();
});

figma.on("selectionchange", () => {
  const page = figma.currentPage;
  const id = actionTarget(page);
  if (selectionPage !== page.id) {
    selectionPage = page.id;
    lastAction = id;
    publishState();
    return;
  }
  if (lastAction === id) return;
  lastAction = id;
  const surface = pages.get(page.id);
  const program = surface?.program;
  if (!id || !surface || !program) return;
  void enqueue(async () => {
    if (surface.program !== program || stream?.page.id === page.id || figma.currentPage.id !== page.id) return;
    await activate(page, surface, program, surface.renderer.actionFor(id));
  });
});

figma.ui.onmessage = (message: unknown) => {
  if (!isPanelMessage(message)) return;
  return enqueue(async () => {
    switch (message.type) {
      case "image-result":
        images.receive(message.source, message.bytes);
        break;
      case "get-settings": {
        const saved: unknown = await figma.clientStorage.getAsync(settingsKey);
        post({ type: "library", spec: pluginLibrary.toSpec(), tools: pluginLibrary.getToolSpecs() });
        post({ type: "settings", settings: isSettings(saved) ? saved : defaultSettings, saved: false });
        break;
      }
      case "save-settings": {
        await figma.clientStorage.setAsync(settingsKey, message.settings);
        post({ type: "settings", settings: message.settings, saved: true });
        break;
      }
      case "render":
        if (stream) report("Finish the current stream before rendering another program.", true);
        else await renderSource(figma.currentPage, message.source, message.theme, { placement: message.placement });
        break;
      case "canvas-command":
        if (stream) report("Finish the current stream before changing the canvas.", true);
        else canvasCommand(message.command);
        break;
      case "apply-patch":
        if (stream) report("Finish the current stream before applying a patch.", true);
        else await applyPatch(figma.currentPage, message.session, message.source);
        break;
      case "retry-tool": {
        const page = figma.currentPage;
        const surface = pages.get(page.id);
        const program = surface?.program;
        if (surface && program?.id === message.session && stream?.page.id !== page.id) {
          await activate(page, surface, program, () => program.retryTool(message.statement));
        }
        break;
      }
      case "set-theme": {
        const page = figma.currentPage;
        const surface = pages.get(page.id);
        const program = surface?.program;
        if (surface && program?.id === message.session && stream?.page.id !== page.id) {
          surface.theme = message.theme;
          await redraw(page, surface, program);
        }
        break;
      }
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
        stream = { id: message.id, page: figma.currentPage, theme: message.theme, ...(message.patchSession === undefined ? {} : { patchSession: message.patchSession }), showedPreview: false, diagnostics: [] };
        publishState();
        break;
      case "stream-preview": {
        if (!stream || stream.id !== message.id || stream.patchSession !== undefined) break;
        const { page, theme } = stream;
        stream.diagnostics = [...(message.diagnostics ?? [])];
        if (message.root) {
          const canvas = await surfaceFor(page).renderer.render(message.root, {
            theme, streaming: true, onError: (error) => stream?.diagnostics.push(error),
          });
          if (canvas) canvas.setPluginData(canvasKey, "1");
          if (canvas && !stream.showedPreview && figma.currentPage.id === page.id) api.viewport.scrollAndZoomIntoView([canvas]);
          stream.showedPreview = true;
        }
        if (page.id === figma.currentPage.id) post({ type: "diagnostics", errors: stream.diagnostics });
        break;
      }
      case "stream-end": {
        if (!stream || stream.id !== message.id) break;
        const { page, theme, showedPreview, patchSession } = stream;
        stream = undefined;
        try {
          if (message.outcome !== "complete") {
            await resumeSurface(page);
          } else if (patchSession !== undefined) {
            await applyPatch(page, patchSession, message.source, message.id);
          } else if (message.source.trim()) {
            await renderSource(page, message.source, theme, { id: message.id, showedPreview });
          } else {
            await resumeSurface(page);
            report("The endpoint returned no OpenUI program.", true, message.id);
          }
        } finally {
          post({ type: "stream-finished", id: message.id });
        }
        break;
      }
    }
  }, "id" in message ? message.id : undefined);
};

figma.showUI(__html__, { width: 420, height: 620, themeColors: true });
