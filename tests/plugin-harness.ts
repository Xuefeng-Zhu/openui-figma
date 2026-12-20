import { vi } from "vitest";
import type { FigmaLibrary } from "../src/figma-library";
import { FigmaMock, type MockFrame } from "../src/figma-mock";
import type { PanelMessage, PluginMessage } from "../src/protocol";

// Loads the plugin sandbox against a fresh FigmaMock and records its replies.
export type CanvasState = Extract<PluginMessage, { type: "canvas-state" }>;

export function layer(canvas: MockFrame, statement: string): MockFrame {
  const work = [canvas];
  while (work.length) {
    const node = work.pop()!;
    if (node.getPluginData("statementId") === statement) return node;
    work.push(...node.children.filter((child) => child.type === "FRAME"));
  }
  throw new Error(`No layer for ${statement}`);
}

export async function plugin(configure?: (library: FigmaLibrary) => void, allowSetupFailure = false) {
  vi.resetModules();
  const figma = new FigmaMock();
  const events: PluginMessage[] = [];
  const ui: { onmessage?: (message: PanelMessage) => Promise<void>; postMessage: (message: PluginMessage) => void } = {
    postMessage: (message) => events.push(message),
  };
  const notify = vi.fn();
  vi.stubGlobal("figma", Object.assign(figma, { ui, notify, showUI() {} }));
  vi.stubGlobal("__html__", "");
  if (configure) {
    const config = await import("../src/plugin-config");
    if (allowSetupFailure) config.configurePluginLibrary(configure);
    else configure(config.pluginLibrary);
  }
  await import("../src/main");
  const send = (message: PanelMessage) => ui.onmessage!(message);
  function canvas() {
    const node = figma.currentPage.children[0];
    if (node?.type !== "FRAME") throw new Error("Expected a canvas frame");
    return node;
  }
  function state() {
    return events.filter((message): message is CanvasState => message.type === "canvas-state").at(-1)!;
  }
  async function select(...nodes: typeof figma.currentPage.selection) {
    figma.currentPage.selection = nodes;
    await send({ type: "get-settings" });
  }
  return { figma, notify, events, send, canvas, state, select };
}
