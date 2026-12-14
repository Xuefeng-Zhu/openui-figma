import { BuiltinActionType, type ActionEvent, type OpenUIError } from "@openuidev/lang-core";
import { canvasKey, findCanvas, nextCanvasOrigin, selectionOrigin, stripPluginData } from "./canvas-commands";
import type { FigmaAPI, NativePage } from "./figma-api";
import { InteractiveProgram } from "./interactive-program";
import { librarySetupError, pluginLibrary } from "./plugin-config";
import { defaultSettings, isPanelMessage, isSettings, type PanelMessage, type PluginMessage, type RenderPlacement } from "./protocol";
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

const host = figma;
const api: FigmaAPI = host;
const images = new ImageFills(api, (source) => post({ type: "load-image", source }));
const pages = new Map<string, Surface>();
const settingsKey = "openui.endpoint.v1";
interface Stream {
  id: number;
  page: PageNode;
  theme: Theme;
  patchSession?: number;
  preview?: FigmaRenderer;
  diagnostics: OpenUIError[];
}
let stream: Stream | undefined;
type PreviewMessage = Extract<PanelMessage, { type: "stream-preview" }>;
let incomingStream: { id: number; patch: boolean } | undefined;
interface QueuedPreview {
  message: PreviewMessage | undefined;
  completion: Promise<void>;
}
let queuedPreview: QueuedPreview | undefined;
let pending = Promise.resolve();
let nextSession = 0;
let selectionPage = host.currentPage.id;
let lastAction: string | undefined;
let lastDiagnostics: string | undefined;
let panelChannel: string | undefined;

function post(message: PluginMessage) {
  host.ui.postMessage(panelChannel ? { ...message, channel: panelChannel } : message);
}

function publishDiagnostics(errors: OpenUIError[]) {
  if (librarySetupError) errors = [{ source: "runtime", code: "runtime-error", message: librarySetupError }];
  const key = JSON.stringify(errors);
  if (key === lastDiagnostics) return;
  lastDiagnostics = key;
  post({ type: "diagnostics", errors });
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
  const id = host.currentPage.id;
  const surface = pages.get(id);
  const view = stream?.page.id === id ? undefined : surface?.view;
  publishDiagnostics(stream?.page.id === id ? stream.diagnostics : surface?.rejectedDiagnostics ?? surface?.view?.errors ?? []);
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
    if (text) post({
      type: "to-assistant",
      action: { source, text, context: event.params.context, formState: event.formState, formName: event.formName },
    });
  } else if (event.type === BuiltinActionType.OpenUrl) {
    const url = event.params.url;
    if (typeof url === "string" && /^https?:\/\/[^\s/]+/i.test(url)) host.openExternal(url);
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
  const previousError = surface.view?.errors[0]?.message;
  await paintCommitted(surface, program, view);
  if (page.id === host.currentPage.id) {
    const error = view.errors[0]?.message;
    if (error !== previousError) report(error ?? "Canvas updated.", !!error);
    publishState();
  }
}

async function paintCommitted(surface: Surface, program: InteractiveProgram, view: ReturnType<InteractiveProgram["render"]>) {
  const canvas = await surface.renderer.render(view.root, renderOptions(surface.theme, program, view));
  if (canvas && canvas.getPluginData(canvasKey) !== "1") canvas.setPluginData(canvasKey, "1");
  surface.view = view;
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
    theme, actions: view.actions, fieldErrors: view.fieldErrors, tools: view.tools, tables: view.tables,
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
      if (surface.program === program && host.currentPage.id === page.id && !stream) {
        report(error instanceof Error ? error.message : "The action failed.", true);
      }
    }).finally(() => scheduleUpdate(page, surface, program));
  }
  await redraw(page, surface, program);
}

interface RenderRequest {
  placement?: RenderPlacement;
  id?: number;
  preview?: FigmaRenderer;
}

async function renderSource(page: PageNode, source: string, theme: Theme, request: RenderRequest = {}) {
  const { placement, id, preview } = request;
  const selection = placement === "selection" ? selectionOrigin(host.currentPage.selection) : undefined;
  if (placement === "selection" && !selection) {
    report("Select a layer before rendering at the selection.", true);
    return;
  }

  let surface: Surface | undefined;
  const program = new InteractiveProgram(++nextSession, source, (event, currentSource) => handleAction(currentSource, event), pluginLibrary);
  program.mount(() => { if (surface) scheduleUpdate(page, surface, program); });
  const view = program.render();
  if (!view.root && !view.waitingForRoot) {
    program.dispose();
    surfaceFor(page).rejectedDiagnostics = view.errors;
    if (page.id === host.currentPage.id) publishState();
    report(view.errors[0]?.message || "No component could be rendered. Try starting with root = Stack([...]).", true, id);
    return;
  }

  const newPage = placement === "new-page";
  if (newPage) {
    page = host.createPage();
    page.name = "OpenUI";
  }
  surface = surfaceFor(page);
  const renderer = surface.program ? surface.renderer : preview ?? surface.renderer;
  const origin = selection ?? (renderer.canvas ? undefined : nextCanvasOrigin(page));
  let canvas;
  try {
    const options = renderOptions(theme, program, view);
    if (preview && preview !== renderer) {
      // Check the final layout on the staged tree before changing existing layers.
      await preview.render(view.root, { ...options, streaming: true, onError: undefined });
    }
    canvas = await renderer.render(view.root, options);
    if (canvas) {
      if (renderer === preview) canvas.name = "OpenUI";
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
  surface.renderer = renderer;
  surface.program = program;
  surface.theme = theme;
  surface.rejectedDiagnostics = undefined;
  surface.view = view;
  if (host.currentPage.id === page.id) {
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
    if (id !== undefined && host.currentPage.id === page.id) publishState();
    report("Render a program on this page before applying a patch.", true, id);
    return;
  }
  const result = await program.applyPatch(source, (view) => paintCommitted(surface, program, view));
  if (result.status === "rejected") {
    surface.rejectedDiagnostics = result.errors;
    if (id !== undefined) await redraw(page, surface, program);
    else if (host.currentPage.id === page.id) publishState();
    report(result.errors[0]?.message ?? "The patch leaves no component to render.", true, id);
    return;
  }
  const hadRejection = !!surface.rejectedDiagnostics;
  surface.rejectedDiagnostics = undefined;
  if (result.status === "unchanged") {
    if (id !== undefined || hadRejection) await redraw(page, surface, program);
    report("The patch contains no changes to apply.", false, id);
    return;
  }
  surface.view = result.view;
  if (page.id === host.currentPage.id) {
    publishState();
    post({ type: "program-source", source: program.source });
  }
  const issues = surface.view?.errors.filter(({ source }) => source === "parser" || source === "runtime").length ?? 0;
  report(issues ? `Applied patch with ${issues} issue${issues === 1 ? "" : "s"}.` : "Patch applied.", !!issues, id);
}

async function resumeSurface(page: NativePage) {
  const surface = pages.get(page.id);
  if (surface?.program) await redraw(page, surface, surface.program);
  else if (host.currentPage.id === page.id) publishState();
}

async function discardPreview({ preview, page }: Stream) {
  if (!preview || pages.get(page.id)?.renderer === preview) return;
  const staged = preview.canvas;
  await preview.render(null);
  const committed = pages.get(page.id)?.renderer.canvas;
  if (staged && committed && host.currentPage.id === page.id) api.viewport.scrollAndZoomIntoView([committed]);
}

function canvasCommand(command: "clear" | "detach") {
  const page = host.currentPage;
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

host.on("currentpagechange", () => {
  const page = host.currentPage;
  selectionPage = page.id;
  lastAction = actionTarget(page);
  publishState();
});

host.on("selectionchange", () => {
  const page = host.currentPage;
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
    if (surface.program !== program || stream?.page.id === page.id || host.currentPage.id !== page.id) return;
    await activate(page, surface, program, surface.renderer.actionFor(id));
  });
});

async function paintPreview(message: PreviewMessage) {
  if (!stream || stream.id !== message.id || stream.patchSession !== undefined) return;
  const active = stream;
  const { page, theme } = active;
  active.diagnostics = [...(message.diagnostics ?? [])];
  if (!message.root) {
    await discardPreview(active);
    active.preview = undefined;
  } else {
    const preview = active.preview ??= new FigmaRenderer(api, page, pluginLibrary, images);
    const first = !preview.canvas;
    const origin = first ? nextCanvasOrigin(page) : undefined;
    try {
      const canvas = await preview.render(message.root, {
        theme, streaming: true, onError: (error) => active.diagnostics.push(error),
      });
      if (canvas && first) {
        canvas.name = "OpenUI preview";
        if (origin) {
          canvas.x = origin.x;
          canvas.y = origin.y;
        }
        if (host.currentPage.id === page.id) api.viewport.scrollAndZoomIntoView([canvas]);
      }
    } catch (error) {
      await discardPreview(active);
      active.preview = undefined;
      throw error;
    }
  }
  if (page.id === host.currentPage.id) publishDiagnostics(active.diagnostics);
}

function queuePreview(message: PreviewMessage): Promise<void> | undefined {
  if (!incomingStream || incomingStream.id !== message.id || incomingStream.patch) return;
  if (queuedPreview) {
    queuedPreview.message = message;
    return queuedPreview.completion;
  }
  const batch: QueuedPreview = {
    message,
    completion: enqueue(() => {
      if (queuedPreview === batch) queuedPreview = undefined;
      if (batch.message) return paintPreview(batch.message);
    }, message.id),
  };
  queuedPreview = batch;
  return batch.completion;
}

host.ui.onmessage = (message: unknown) => {
  if (!isPanelMessage(message)) return;
  if (message.type === "get-settings" && message.channel) panelChannel = message.channel;
  if (librarySetupError) {
    publishDiagnostics([]);
    report(librarySetupError, true, "id" in message ? message.id : undefined);
    if (message.type === "stream-end") post({ type: "stream-finished", id: message.id });
    return;
  }
  if (message.type === "stream-preview") return queuePreview(message);
  if (message.type === "stream-end") {
    if (incomingStream?.id !== message.id) return;
    // Completion drains the newest preview. Cancellation skips it and waits only for the paint in progress.
    if (queuedPreview && message.outcome !== "complete") queuedPreview.message = undefined;
    queuedPreview = undefined;
    incomingStream = undefined;
  } else if (message.type === "stream-start") {
    if (queuedPreview) queuedPreview.message = undefined;
    queuedPreview = undefined;
    incomingStream = { id: message.id, patch: message.patchSession !== undefined };
  }
  return enqueue(async () => {
    switch (message.type) {
      case "image-result":
        images.receive(message.source, message.bytes);
        break;
      case "get-settings": {
        const saved: unknown = await host.clientStorage.getAsync(settingsKey);
        post({ type: "library", spec: pluginLibrary.toSpec(), tools: pluginLibrary.getToolSpecs() });
        post({ type: "settings", settings: isSettings(saved) ? saved : defaultSettings, saved: false });
        break;
      }
      case "save-settings": {
        await host.clientStorage.setAsync(settingsKey, message.settings);
        post({ type: "settings", settings: message.settings, saved: true });
        break;
      }
      case "render":
        if (stream) report("Finish the current stream before rendering another program.", true);
        else await renderSource(host.currentPage, message.source, message.theme, { placement: message.placement });
        break;
      case "canvas-command":
        if (stream) report("Finish the current stream before changing the canvas.", true);
        else canvasCommand(message.command);
        break;
      case "apply-patch":
        if (stream) report("Finish the current stream before applying a patch.", true);
        else await applyPatch(host.currentPage, message.session, message.source);
        break;
      case "retry-tool": {
        const page = host.currentPage;
        const surface = pages.get(page.id);
        const program = surface?.program;
        if (surface && program?.id === message.session && stream?.page.id !== page.id) {
          await activate(page, surface, program, () => program.retryTool(message.statement));
        }
        break;
      }
      case "set-theme": {
        const page = host.currentPage;
        const surface = pages.get(page.id);
        const program = surface?.program;
        if (surface && program?.id === message.session && stream?.page.id !== page.id) {
          surface.theme = message.theme;
          await redraw(page, surface, program);
        }
        break;
      }
      case "edit-field": {
        const page = host.currentPage;
        const surface = pages.get(page.id);
        if (surface?.program?.id === message.session && stream?.page.id !== page.id) {
          surface.program.edit(message.field, message.value);
          await redraw(page, surface, surface.program);
        }
        break;
      }
      case "stream-start":
        if (stream) {
          if (stream.page.id !== host.currentPage.id) pages.get(stream.page.id)?.program?.setToolsEnabled(true);
          await discardPreview(stream);
        }
        stream = { id: message.id, page: host.currentPage, theme: message.theme, patchSession: message.patchSession, diagnostics: [] };
        pages.get(stream.page.id)?.program?.setToolsEnabled(false);
        publishState();
        break;
      case "stream-end": {
        if (!stream || stream.id !== message.id) break;
        const active = stream;
        const { page, theme, preview, patchSession } = active;
        stream = undefined;
        try {
          if (message.outcome !== "complete") {
            await resumeSurface(page);
          } else if (patchSession !== undefined) {
            await applyPatch(page, patchSession, message.source, message.id);
          } else if (message.source.trim()) {
            await renderSource(page, message.source, theme, { id: message.id, preview });
          } else {
            await resumeSurface(page);
            report("The endpoint returned no OpenUI program.", true, message.id);
          }
        } catch (error) {
          await resumeSurface(page);
          report(error instanceof Error ? error.message : "The plugin could not finish the request.", true, message.id);
        } finally {
          try {
            pages.get(page.id)?.program?.setToolsEnabled(true);
            await discardPreview(active);
          } finally {
            post({ type: "stream-finished", id: message.id });
          }
        }
        break;
      }
    }
  }, "id" in message ? message.id : undefined);
};

host.showUI(__html__, { width: 420, height: 620, themeColors: true });
if (librarySetupError) host.notify(librarySetupError, { error: true });
