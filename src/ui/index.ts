import { defaultSettings, type EndpointSettings, type PanelMessage, type PluginMessage } from "../protocol";
import { chatTokens, completionUrl, type ChatMessage } from "./chat";
import { streamProgram } from "./stream";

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
const settingsStatus = field<HTMLElement>("settings-status");
const generate = field<HTMLButtonElement>("generate");
const submit = field<HTMLButtonElement>("submit");
const cancel = field<HTMLButtonElement>("cancel");
let active: AbortController | undefined;
let sequence = 0;
let rendering = false;
let terminalSequence = 0;
let history: ChatMessage[] = [];

function send(message: PanelMessage) {
  parent.postMessage({ pluginMessage: message }, "*");
}

function status(text: string, error = false) {
  output.textContent = text;
  output.dataset.error = String(error);
}

function updateControls() {
  generate.disabled = submit.disabled = !!active || rendering;
  cancel.disabled = !active || active.signal.aborted;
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

field("chat").addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = prompt.value.trim();
  if (!content || active || rendering) return;
  const controller = new AbortController();
  active = controller;
  const id = ++sequence;
  const turn = [...history, { role: "user" as const, content }];
  status("Streaming response…");
  updateControls();
  const result = await streamProgram(id, theme.value === "dark" ? "dark" : "light",
    chatTokens(readSettings(), turn, controller.signal), controller, send);
  if (result.source) source.value = result.source;
  if (result.error || controller.signal.aborted) {
    terminalSequence = id;
    status(result.error ?? "Stream cancelled.", !!result.error);
  }
  else {
    if (result.source.trim()) history = [...turn, { role: "assistant", content: result.source }];
    status("Finishing render…");
  }
  active = undefined;
  updateControls();
});

cancel.addEventListener("click", () => {
  active?.abort();
  updateControls();
});

field("render").addEventListener("submit", (event) => {
  event.preventDefault();
  if (active || rendering) return;
  rendering = true;
  updateControls();
  status("Rendering…");
  send({ type: "render", source: source.value, theme: theme.value === "dark" ? "dark" : "light" });
});

window.addEventListener("message", (event) => {
  if (event.source !== parent) return;
  const message = event.data?.pluginMessage as PluginMessage | undefined;
  if (message?.type === "settings") {
    fillSettings(message.settings);
    if (message.saved) settingsStatus.textContent = "Settings saved.";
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
send({ type: "get-settings" });
