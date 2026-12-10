import { afterEach, expect, test, vi } from "vitest";
import { FigmaMock, type MockFrame } from "../src/figma-mock";
import type { PanelMessage, PluginMessage } from "../src/protocol";
import { recordings } from "../src/ui/recordings";
import { serialize } from "./serialize";

type CanvasState = Extract<PluginMessage, { type: "canvas-state" }>;

function layer(canvas: MockFrame, statement: string): MockFrame {
  const work = [canvas];
  while (work.length) {
    const node = work.pop()!;
    if (node.getPluginData("statementId") === statement) return node;
    work.push(...node.children.filter((child) => child.type === "FRAME"));
  }
  throw new Error(`No layer for ${statement}`);
}

async function plugin() {
  vi.resetModules();
  const figma = new FigmaMock();
  const events: PluginMessage[] = [];
  const ui: { onmessage?: (message: PanelMessage) => Promise<void>; postMessage: (message: PluginMessage) => void } = {
    postMessage: (message) => events.push(message),
  };
  vi.stubGlobal("figma", Object.assign(figma, { ui, showUI() {} }));
  vi.stubGlobal("__html__", "");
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
  return { figma, events, send, canvas, state, select };
}

afterEach(() => vi.unstubAllGlobals());

test("selection and panel edits change bound fields in place; Run gates Set and Reset restores defaults", async () => {
  const { events, send, canvas, state, select, figma } = await plugin();
  const form = recordings.find(({ id }) => id === "form")!;
  await send({ type: "render", source: form.trace.map(([, chunk]) => chunk).join(""), theme: "light" });
  const original = canvas();
  const initialNodes = figma.stats.created;
  const session = state().session!;
  const field = state().fields.find(({ label }) => label === "Workspace name")!;
  expect(field.value).toBe("Design Studio");

  await send({ type: "edit-field", session, field: field.id, value: "New Workspace" });
  expect(state().state.$workspace).toBe("New Workspace");
  expect(serialize([canvas()])).toContain("New Workspace");

  const monthly = layer(canvas(), "monthly");
  await select(monthly.children[0]);
  expect(state().state.$cadence).toBe("monthly");

  const releases = layer(canvas(), "releases");
  await select(releases);
  expect(state().state.$subscriptions).toEqual({ summary: true, releases: true });
  await select(releases.children[0]);
  expect(state().state.$subscriptions).toEqual({ summary: true, releases: true });

  const [save, reset] = layer(canvas(), "actions").children;
  const confirmation = layer(canvas(), "confirmation");
  expect(confirmation.visible).toBe(false);
  await send({ type: "edit-field", session, field: field.id, value: "" });
  await select(save);
  expect(events).toContainEqual(expect.objectContaining({
    type: "status", error: true, text: expect.stringContaining("Enter a workspace name"),
  }));
  expect(state().state.$saved).toBe(false);
  await send({ type: "edit-field", session, field: field.id, value: "New Workspace" });
  await select();
  await select(save);
  expect(state().state.$saved).toBe(true);
  expect(confirmation.visible).toBe(true);
  await select(reset);
  expect(state().state).toMatchObject({
    $workspace: "Design Studio", $cadence: "weekly", $subscriptions: { summary: true, releases: false }, $saved: false,
  });
  expect(canvas()).toBe(original);
  expect(layer(canvas(), "monthly")).toBe(monthly);
  expect(figma.stats).toMatchObject({ created: initialNodes, removed: 0 });
});

test("tab selection retains panel layers and buttons dispatch ToAssistant and OpenUrl", async () => {
  const { send, select, state, canvas, events, figma } = await plugin();
  const source = [
    'root = Stack([tabs, follow, link])',
    'tabs = Tabs([first, second])',
    'first = TabItem("a", "First", [intro])',
    'second = TabItem("b", "Second", [details])',
    'intro = TextContent("Introduction")',
    'details = TextContent("Details")',
    'follow = Button("Explain", Action([@ToAssistant("Explain the changes", {item: "report"})]))',
    'link = Button("Open docs", Action([@OpenUrl("https://example.com/docs")]))',
  ].join("\n");
  await send({ type: "render", source, theme: "dark" });
  const [intro, details] = [layer(canvas(), "intro"), layer(canvas(), "details")];
  expect(intro.visible).toBe(true);
  expect(details.visible).toBe(false);
  await select(layer(canvas(), "second"));
  expect(state().state["Tabs/tabs"]).toBe("b");
  expect(intro.visible).toBe(false);
  expect(details.visible).toBe(true);
  expect(layer(canvas(), "intro")).toBe(intro);
  expect(layer(canvas(), "details")).toBe(details);
  await select(layer(canvas(), "follow"));
  expect(events).toContainEqual(expect.objectContaining({
    type: "to-assistant",
    action: expect.objectContaining({ source, text: "Explain the changes", context: { item: "report" } }),
  }));
  await select(layer(canvas(), "link"));
  expect(figma.openedUrls).toEqual(["https://example.com/docs"]);
  await select(layer(canvas(), "link"), layer(canvas(), "follow"));
  expect(figma.openedUrls).toHaveLength(1);
});

test("renders at the selection bounds and renders on a new page without affecting the original page", async () => {
  const { figma, send, select, events } = await plugin();
  const firstPage = figma.currentPage;
  const anchor = figma.createFrame();
  anchor.x = 200;
  anchor.y = -90;
  const nested = figma.createRectangle();
  nested.x = 13;
  nested.y = 24;
  anchor.appendChild(nested);

  const source = 'root = TextContent("Inserted")';
  await send({ type: "render", placement: "selection", source, theme: "light" });
  expect(firstPage.children).toEqual([anchor]);
  expect(events.at(-1)).toMatchObject({ type: "status", error: true, text: expect.stringContaining("Select a layer") });

  await select(nested);
  await send({ type: "render", placement: "selection", source, theme: "light" });
  const [, positioned] = firstPage.children;
  expect(positioned).toMatchObject({ x: 213, y: -66, type: "FRAME" });
  expect(figma.viewport.lastZoom).toEqual([positioned]);

  await send({ type: "render", placement: "new-page", source: "invalid", theme: "light" });
  expect(figma.root.children).toEqual([firstPage]);
  await send({ type: "render", placement: "new-page", source, theme: "dark" });
  const secondPage = figma.currentPage;
  expect(secondPage).not.toBe(firstPage);
  expect(secondPage.name).toBe("OpenUI");
  expect(secondPage.children).toHaveLength(1);
  expect(serialize(secondPage.children)).toContain("Inserted");
  expect(firstPage.children).toEqual([anchor, positioned]);

  await send({ type: "canvas-command", command: "clear" });
  expect(secondPage.children).toEqual([]);
  expect(firstPage.children).toEqual([anchor, positioned]);
});

test("detach removes plugin data and actions recursively while retaining native layers", async () => {
  const { figma, send, select, canvas, state, events } = await plugin();
  const source = [
    "root = Stack([photo, follow])",
    'photo = Image("Photo", "https://example.com/photo.png")',
    'follow = Button("Explain", Action([@ToAssistant("Continue")]))',
  ].join("\n");
  await send({ type: "render", source, theme: "light" });
  const native = canvas();
  const follow = layer(native, "follow");
  function subtree(frame: MockFrame): typeof frame.children {
    return [frame, ...frame.children.flatMap((node) => node.type === "FRAME" ? subtree(node) : [node])];
  }
  const layers = subtree(native);
  expect(layers.some((node) => !!node.getPluginData("statementId"))).toBe(true);
  expect(layers.some((node) => !!node.getPluginData("imageSource"))).toBe(true);
  await send({ type: "canvas-command", command: "detach" });
  expect(state().session).toBeNull();
  expect(figma.currentPage.children).toEqual([native]);
  expect(subtree(native)).toEqual(layers);
  for (const node of layers) expect(node.getPluginDataKeys()).toEqual([]);
  await select(follow);
  expect(events.some(({ type }) => type === "to-assistant")).toBe(false);

  await send({ type: "render", source, theme: "light" });
  expect(figma.currentPage.children).toHaveLength(2);
  await send({ type: "canvas-command", command: "clear" });
  expect(figma.currentPage.children).toEqual([native]);
  expect(subtree(native)).toEqual(layers);
});

test("recognizes a Phase 1 canvas by its root statement without treating unrelated frames as generated", async () => {
  const { figma, send, select } = await plugin();
  const unrelated = figma.createFrame();
  unrelated.name = "OpenUI";
  const legacy = figma.createFrame();
  legacy.name = "OpenUI";
  const root = figma.createFrame();
  root.setPluginData("statementId", "root");
  legacy.appendChild(root);
  await select(root);
  await send({ type: "canvas-command", command: "detach" });
  expect(root.getPluginDataKeys()).toEqual([]);
  expect(figma.currentPage.children).toEqual([unrelated, legacy]);
  await send({ type: "canvas-command", command: "clear" });
  expect(figma.currentPage.children).toEqual([unrelated, legacy]);
});
