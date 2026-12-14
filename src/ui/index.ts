import type { ToolSpec } from "@openuidev/lang-core";
import type { FigmaLibrarySpec } from "../figma-library";
import { pluginLibrary } from "../plugin-config";
import { promptForLibrary } from "../prompt";
import { defaultSettings, type AssistantAction, type EndpointSettings, type PanelMessage, type PluginMessage, type RenderPlacement } from "../protocol";
import { chatTokens, completionUrl, type ChatMessage } from "./chat";
import { loadImage } from "./images";
import { recordings } from "./recordings";
import { replayTokens } from "./replay";
import { statePanel } from "./state";
import { streamProgram } from "./stream";
import { toolPanel } from "./tools";

function field<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing panel element: ${id}`);
  return element as T;
}

const prompt = field<HTMLTextAreaElement>("prompt");
const source = field<HTMLTextAreaElement>("program");
const theme = field<HTMLSelectElement>("theme");
const baseUrl = field<HTMLInputElement>("base-url");
const model = field<HTMLInputElement>("model");
const apiKey = field<HTMLInputElement>("api-key");
const output = field<HTMLElement>("status");
const diagnostics = field<HTMLUListElement>("diagnostics");
const settingsStatus = field<HTMLElement>("settings-status");
const generate = field<HTMLButtonElement>("generate");
const submit = field<HTMLButtonElement>("submit");
const edit = field<HTMLButtonElement>("generate-patch");
const apply = field<HTMLButtonElement>("apply-patch");
const cancel = field<HTMLButtonElement>("cancel");
const gallery = field("examples");
const newPage = field<HTMLButtonElement>("new-page");
const atSelection = field<HTMLButtonElement>("at-selection");
const clear = field<HTMLButtonElement>("clear");
const detach = field<HTMLButtonElement>("detach");
const showTools = toolPanel(field("tool-activity"), send);
const showState = statePanel(field("fields"), field("state-values"), send);
const exampleButtons = recordings.map((recording) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "example secondary";
  const title = document.createElement("strong");
  const description = document.createElement("span");
  title.textContent = recording.name;
  description.textContent = recording.description;
  button.append(title, description);
  gallery.append(button);
  button.addEventListener("click", () => {
    history = [];
    void play(`Replaying ${recording.name}…`, (signal) => replayTokens(recording.trace, signal));
  });
  return button;
});
let canvasSession: number | null = null;
let canvasSource: string | undefined;
let librarySpec: FigmaLibrarySpec = pluginLibrary.toSpec();
let toolSpecs: ToolSpec[] = [];
let active: AbortController | undefined;
let sequence = 0;
let rendering = false;
let finalizing = false;
let terminalSequence = 0;
let history: ChatMessage[] = [];
const conversations = new Map<string, ChatMessage[]>();

function send(message: PanelMessage) {
  parent.postMessage({ pluginMessage: message }, "*");
}

function status(text: string, error = false) {
  output.textContent = text;
  output.dataset.error = String(error);
}

function updateControls() {
  generate.disabled = submit.disabled = !!active || finalizing || rendering;
  theme.disabled = generate.disabled;
  edit.disabled = apply.disabled = generate.disabled || canvasSession === null;
  cancel.disabled = !active || active.signal.aborted;
  for (const button of [...exampleButtons, newPage, atSelection, clear, detach]) {
    button.disabled = generate.disabled;
  }
}

function readSettings(): EndpointSettings {
  return { baseUrl: baseUrl.value.trim(), model: model.value.trim(), apiKey: apiKey.value.trim() };
}

function fillSettings(settings: EndpointSettings) {
  baseUrl.value = settings.baseUrl;
  model.value = settings.model;
  apiKey.value = settings.apiKey;
}

field("settings").addEventListener("submit", (event) => {
  event.preventDefault();
  const settings = readSettings();
  try {
    completionUrl(settings.baseUrl);
    send({ type: "save-settings", settings });
  } catch (error) {
    settingsStatus.textContent = error instanceof Error ? error.message : "Unable to save endpoint settings.";
  }
});

async function play(label: string, tokens: (signal: AbortSignal) => AsyncIterable<string>, patchSession?: number) {
  if (active || finalizing || rendering) return;
  const controller = new AbortController();
  active = controller;
  const id = ++sequence;
  status(label);
  updateControls();
  const result = await streamProgram(id, theme.value === "dark" ? "dark" : "light",
    tokens(controller.signal), controller, send, { spec: librarySpec, functions: pluginLibrary.getFunctionImplementations(), patchSession });
  if (result.source && (patchSession === undefined || (!result.error && !controller.signal.aborted))) {
    source.value = result.source;
  }
  if (result.error || controller.signal.aborted) {
    terminalSequence = id;
    status(result.error ?? "Stream cancelled.", !!result.error);
  } else {
    status("Finishing render…");
  }
  active = undefined;
  finalizing = true;
  updateControls();
  return !result.error && !controller.signal.aborted ? result.source : undefined;
}

async function submitTurn(content: string, previous: ChatMessage[]) {
  const turn = [...previous, { role: "user" as const, content }];
  const answer = await play("Streaming response…", (signal) => chatTokens(readSettings(), turn, signal, undefined, promptForLibrary(librarySpec, toolSpecs.length ? { tools: toolSpecs } : undefined)));
  if (answer?.trim()) {
    history = [...turn, { role: "assistant", content: answer }];
    conversations.set(answer, history);
  }
}

edit.addEventListener("click", () => {
  const change = prompt.value.trim();
  if (!change || canvasSession === null || canvasSource === undefined) return;
  const turn: ChatMessage[] = [
    { role: "assistant", content: canvasSource },
    { role: "user", content: change },
  ];
  const system = promptForLibrary(librarySpec, { editMode: true, ...(toolSpecs.length ? { tools: toolSpecs } : {}) });
  void play("Streaming patch…", (signal) => chatTokens(readSettings(), turn, signal, undefined, system), canvasSession);
});

function continueChat(action: AssistantAction) {
  if (active || finalizing || rendering) {
    status("Wait for the current render before continuing the chat.");
    return;
  }
  const previous = conversations.get(action.source) ?? [{ role: "assistant" as const, content: action.source }];
  const data = [
    ...(action.context === undefined ? [] : [`Context: ${JSON.stringify(action.context)}`]),
    ...(action.formName === undefined ? [] : [`Form name: ${JSON.stringify(action.formName)}`]),
    ...(action.formState && Object.keys(action.formState).length ? [`Form state: ${JSON.stringify(action.formState)}`] : []),
  ];
  prompt.value = action.text;
  void submitTurn([action.text, ...data].join("\n\n"), previous);
}

field("chat").addEventListener("submit", (event) => {
  event.preventDefault();
  const content = prompt.value.trim();
  if (content) void submitTurn(content, history);
});

theme.addEventListener("change", () => {
  if (canvasSession !== null) {
    send({ type: "set-theme", session: canvasSession, theme: theme.value === "dark" ? "dark" : "light" });
  }
});

cancel.addEventListener("click", () => {
  active?.abort();
  updateControls();
});

function render(placement: RenderPlacement) {
  if (active || finalizing || rendering) return;
  rendering = true;
  history = [];
  updateControls();
  status("Rendering…");
  send({ type: "render", source: source.value, theme: theme.value === "dark" ? "dark" : "light", placement });
}

apply.addEventListener("click", () => {
  if (active || finalizing || rendering || canvasSession === null || !source.value.trim()) return;
  rendering = true;
  updateControls();
  send({ type: "apply-patch", session: canvasSession, source: source.value });
});

function canvasCommand(command: "clear" | "detach") {
  if (active || finalizing || rendering) return;
  rendering = true;
  updateControls();
  send({ type: "canvas-command", command });
}

field("render").addEventListener("submit", (event) => {
  event.preventDefault();
  render("current");
});
newPage.addEventListener("click", () => render("new-page"));
atSelection.addEventListener("click", () => render("selection"));
clear.addEventListener("click", () => canvasCommand("clear"));
detach.addEventListener("click", () => canvasCommand("detach"));

// Desktop relays plugin replies through a different window. Bind them to this
// panel instance without depending on the relay's WindowProxy or origin.
const channel = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
window.addEventListener("message", (event) => {
  const message = event.data?.pluginMessage as (PluginMessage & { channel: string }) | undefined;
  if (message?.channel !== channel) return;
  if (message?.type === "load-image") {
    void loadImage(message.source).then((bytes) => send({ type: "image-result", source: message.source, bytes }));
  } else if (message?.type === "library") {
    librarySpec = message.spec;
    toolSpecs = message.tools;
  } else if (message?.type === "settings") {
    fillSettings(message.settings);
    if (message.saved) settingsStatus.textContent = "Settings saved.";
  } else if (message?.type === "diagnostics") {
    diagnostics.hidden = !message.errors.length;
    diagnostics.replaceChildren(...message.errors.map((error) => {
      const item = document.createElement("li");
      const code = document.createElement("strong");
      code.textContent = error.statementId ? `${error.code} · ${error.statementId}` : error.code;
      item.append(code, document.createTextNode(` ${error.message}`));
      if (error.hint) {
        const hint = document.createElement("div");
        hint.textContent = error.hint;
        item.append(hint);
      }
      return item;
    }));
  } else if (message?.type === "program-source") {
    source.value = message.source;
    history = [];
  } else if (message?.type === "canvas-state") {
    canvasSession = message.session;
    canvasSource = message.source;
    if (message.theme) theme.value = message.theme;
    updateControls();
    showState(message);
    showTools(message);
  } else if (message?.type === "to-assistant") {
    continueChat(message.action);
  } else if (message?.type === "stream-finished" && message.id === sequence) {
    finalizing = false;
    updateControls();
  } else if (message?.type === "status") {
    if (message.id !== undefined) {
      if (message.id !== sequence || terminalSequence === sequence) return;
    } else {
      rendering = false;
      updateControls();
    }
    status(message.text, message.error);
  }
});

fillSettings(defaultSettings);
send({ type: "get-settings", channel });
