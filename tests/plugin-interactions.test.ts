import { crc32 } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import type { FigmaLibrary } from "../src/figma-library";
import { createProgramStream } from "../src/language";
import { FigmaMock, type MockFrame } from "../src/figma-mock";
import { promptForLibrary } from "../src/prompt";
import type { PanelMessage, PluginMessage } from "../src/protocol";
import { loadImage } from "../src/ui/images";
import { recordings } from "../src/ui/recordings";
import { streamProgram } from "../src/ui/stream";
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

async function plugin(configure?: (library: FigmaLibrary) => void, allowSetupFailure = false) {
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

afterEach(() => vi.unstubAllGlobals());

test("editing the second slider field moves the second visible thumb past a null entry", async () => {
  const { send, canvas, state } = await plugin();
  await send({ type: "render", theme: "light", source: `
root = Stack([block, TextContent("OK")])
block = Slider("score", "discrete", 0, 10, 1, [1, null, 3], "Scores")
` });

  function checkSlider(second: number) {
    expect(state().fields.map(({ value }) => value)).toEqual(["1", String(second)]);
    const track = layer(canvas(), "block").children.find(({ name }) => name === "Track");
    if (track?.type !== "FRAME") throw new Error("Expected a slider track");
    const thumbs = track.children.filter(({ type }) => type === "ELLIPSE");
    expect(thumbs).toHaveLength(2);
    const travel = track.width - thumbs[0].width;
    expect(thumbs[0].x).toBeCloseTo(travel / 10);
    expect(thumbs[1].x).toBeCloseTo(travel * second / 10);
    expect(serialize([canvas()])).toContain("OK");
  }

  checkSlider(3);
  await send({ type: "edit-field", session: state().session!, field: state().fields[1].id, value: "4" });
  checkSlider(4);
});

test("closing a modal and timing out a bound callout write back to independent text", async () => {
  vi.useFakeTimers();
  try {
    const { send, canvas, state, select } = await plugin();
    await send({ type: "render", theme: "light", source: `
$open = false
$visible = false
root = Stack([open, modal, unset, callout, indicator])
open = Button("Show", Action([@Set($open, true), @Set($visible, true)]))
modal = Modal("Details", $open, [TextContent("Inside")])
unset = Modal("Unset", null, [])
callout = Callout("success", "Saved", "Done", $visible)
indicator = TextContent(($open ? "Open" : "Closed") + ($visible ? " and visible" : " and dismissed"))
` });
    const dialog = layer(canvas(), "modal");
    const banner = layer(canvas(), "callout");
    const indicator = layer(canvas(), "indicator");
    expect(dialog.visible).toBe(false);
    expect(layer(canvas(), "unset").visible).toBe(false);
    expect(banner.visible).toBe(false);
    await select(layer(canvas(), "open"));
    expect(dialog.visible).toBe(true);
    expect(banner.visible).toBe(true);
    expect(serialize([indicator])).toContain("Open and visible");
    const close = dialog.children.find(({ name }) => name === "Close dialog");
    if (!close) throw new Error("Expected a modal close control");
    await select(close);
    expect(dialog.visible).toBe(false);
    expect(state().state.$open).toBe(false);
    expect(serialize([indicator])).toContain("Closed and visible");
    await vi.advanceTimersByTimeAsync(2999);
    expect(banner.visible).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await send({ type: "get-settings" });
    expect(banner.visible).toBe(false);
    expect(state().state.$visible).toBe(false);
    expect(serialize([indicator])).toContain("Closed and dismissed");

    await select(layer(canvas(), "open"));
    expect(vi.getTimerCount()).toBe(1);
    await send({ type: "apply-patch", session: state().session!, source: 'callout = TextContent("Replacement")' });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(state().state.$visible).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("an embedded PNG above the plugin data limit loads and a stale response cannot replace its fill", async () => {
  const { send, events, canvas, state } = await plugin();
  const small = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
  const png = Buffer.from(small, "base64");
  const payload = Buffer.from("tEXtComment\0" + "x".repeat(96_000));
  const chunk = Buffer.alloc(payload.length + 8);
  chunk.writeUInt32BE(payload.length - 4);
  payload.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(payload), chunk.length - 4);
  const large = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
  const oldSource = `data:image/png;base64,${small}`;
  const source = `data:image/png;base64,${large.toString("base64")}`;
  expect(source.length).toBeGreaterThan(100_000);
  await send({ type: "render", theme: "light", source: `root = Image("Sample", "${oldSource}")` });
  const wrapper = layer(canvas(), "root").children[0];
  const image = wrapper?.type === "FRAME" ? wrapper.children[0] : undefined;
  if (image?.type !== "RECTANGLE") throw new Error("Expected an image fill");
  expect(() => image.setPluginData("oversize", source)).toThrow("100 kB");
  const hash = () => image.fills.find((paint) => paint.type === "IMAGE")?.imageHash;
  const placeholder = hash();
  await send({ type: "apply-patch", session: state().session!, source: `root = Image("Sample", "${source}")` });
  expect(events.filter((message) => message.type === "load-image").map(({ source }) => source)).toEqual([oldSource, source]);
  expect(image.getPluginData("imageId")).toMatch(/^\d+$/);
  expect(image.getPluginData("imageSource")).toBe("");
  await send({ type: "image-result", source: oldSource, bytes: await loadImage(oldSource) });
  expect(hash()).toBe(placeholder);
  const bytes = await loadImage(source);
  expect(bytes?.length).toBe(large.length);
  await send({ type: "image-result", source, bytes });
  expect(hash()).toBeDefined();
  expect(hash()).not.toBe(placeholder);
  expect(events.filter((message) => message.type === "status").every(({ error }) => !error)).toBe(true);
});

test("a promoted preview uses an image cached while that preview was on canvas", async () => {
  const { send, events, canvas, figma } = await plugin();
  const link = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
  const source = `root = Image("Sample", "${link}")`;
  const image = (parent: MockFrame) => {
    const wrapper = layer(parent, "root").children[0];
    const rectangle = wrapper?.type === "FRAME" ? wrapper.children[0] : undefined;
    if (rectangle?.type !== "RECTANGLE") throw new Error("Expected an image");
    return rectangle;
  };
  const hash = (node: ReturnType<typeof image>) => node.fills.find((paint) => paint.type === "IMAGE")?.imageHash;
  await send({ type: "render", theme: "light", source });
  const original = image(canvas());
  await figma.setCurrentPageAsync(figma.createPage());
  await send({ type: "stream-start", id: 27, theme: "light" });
  await send({ type: "stream-preview", id: 27, root: createProgramStream().push(source).root });
  const preview = image(canvas());
  const placeholder = hash(preview);
  await send({ type: "image-result", source: link, bytes: await loadImage(link) });
  expect(hash(original)).not.toBe(placeholder);
  expect(hash(preview)).toBe(placeholder);
  await send({ type: "stream-end", id: 27, source, outcome: "complete" });
  expect(image(canvas())).toBe(preview);
  expect(hash(preview)).toBe(hash(original));
  expect(events.filter((message) => message.type === "load-image")).toHaveLength(1);
});

test("selecting an Each-generated table cell button sets the selected row ID", async () => {
  const { send, select, canvas, state, events } = await plugin();
  await send({ type: "render", theme: "light", source: `
$editId = ""
root = Stack([table, picked])
table = Table([names, actions])
rows = [{id: "oak", name: "Oak"}, {id: "pine", name: "Pine"}]
names = Col("Name", rows.name)
actions = Col("Actions", @Each(rows, "row", Button("Edit", @Set($editId, row.id))), "action")
picked = TextContent("Editing " + $editId)
` });
  const table = layer(canvas(), "table");
  const [first, second] = table.children.slice(1);
  if (first?.type !== "FRAME" || second?.type !== "FRAME") throw new Error("Expected table cells");
  const editButton = (row: MockFrame) => {
    const cell = layer(row, "actions").children[0];
    if (cell?.type !== "FRAME") throw new Error("Expected an actions cell");
    return cell.children[0];
  };
  const editPine = editButton(second);
  expect(first.layoutMode).toBe("HORIZONTAL");
  expect(serialize([first])).toContain("Oak");
  expect(serialize([second])).toContain("Pine");
  expect(serialize([second])).toContain("Edit");
  await select(editPine);
  expect(state().state.$editId).toBe("pine");
  expect(serialize([layer(canvas(), "picked")])).toContain("Editing pine");
  expect(table.children[1]).toBe(first);
  expect(table.children[2]).toBe(second);
  expect(editButton(second)).toBe(editPine);
  await select(editButton(first));
  expect(state().state.$editId).toBe("oak");
  expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toMatchObject({ errors: [] });
});

test("EditableTable selection opens typed panel editors and Save and Reset use the named field baseline", async () => {
  const { send, select, canvas, state, events } = await plugin();
  const columns = `[{type: "text", key: "item", header: "Item"},
    {type: "number", key: "count", header: "Count"},
    {type: "select", key: "status", header: "Status", options: [{value: "hold", label: "On hold"}, {value: "ok", label: "Approved"}]},
    {type: "date-single", key: "date", header: "Date"},
    {type: "url", key: "site", header: "Site"}]`;
  await send({ type: "render", theme: "light", source: `
root = Stack([inventory, send])
inventory = EditableTable("stock", ${columns}, [{id: "oak", values: ["Oak", 2, "hold", "2026-01-02", "https://example.com"]}])
send = Button("Send report", @ToAssistant("Report"))
` });
  const table = layer(canvas(), "inventory");
  const grid = table.children[0];
  if (grid?.type !== "FRAME") throw new Error("Expected table grid");
  const cell = (name: string) => {
    const column = grid.children.find((child) => child.name === name);
    const cell = column?.type === "FRAME" ? column.children[1] : undefined;
    if (cell?.type !== "FRAME") throw new Error(`Expected ${name} cell`);
    return cell;
  };
  const edit = async (name: string, type: string, previous: string, next: string) => {
    await select(cell(name).children[0]);
    expect(state().fields).toHaveLength(1);
    const [editor] = state().fields;
    expect(editor).toMatchObject({ label: `stock · oak · ${name}`, type, value: previous });
    if (type === "select") expect(editor.options).toContainEqual({ value: "ok", label: "Approved" });
    await send({ type: "edit-field", session: state().session!, field: editor.id, value: next });
  };
  const control = (name: string) => {
    const bar = table.children.find((child) => child.name === "Table changes");
    const button = bar?.type === "FRAME" ? bar.children.find((child) => child.name === name) : undefined;
    if (!button) throw new Error(`Expected ${name} control`);
    return button;
  };
  const count = cell("Count");
  expect(state().fields).toEqual([]);
  await edit("Item", "text", "Oak", "Oak planks");
  await edit("Count", "number", "2", "3.5");
  await edit("Status", "select", "hold", "ok");
  await edit("Date", "date", "2026-01-02", "2026-05-12");
  await edit("Site", "url", "https://example.com", "https://example.com/oak");
  expect(serialize([table])).toContain("5 changes");
  expect(serialize([cell("Status")])).toContain("Approved");
  expect(state().state.stock).toBeUndefined();
  await select(control("Save Changes"));
  const saved = { stock: { stock: { componentType: "EditableTable", value: [
    { id: "oak", values: ["Oak planks", 3.5, "ok", "2026-05-12T00:00:00.000Z", "https://example.com/oak"] },
  ] } } };
  const actions = () => events.filter((message) => message.type === "to-assistant").map(({ action }) => action);
  expect(actions().at(-1)).toMatchObject({ text: "Save Changes", formState: saved });
  expect(state().state).toMatchObject(saved);

  await edit("Count", "number", "3.5", "8");
  expect(serialize([count])).toContain('"8"');
  await select(control("Reset"));
  expect(cell("Count")).toBe(count);
  expect(serialize([count])).toContain('"3.5"');
  expect(state().fields[0].value).toBe("3.5");
  expect(serialize([table])).not.toContain("Table changes");
  expect(actions()).toHaveLength(1);
  await select(layer(canvas(), "send"));
  expect(actions().at(-1)).toMatchObject({ text: "Report", formState: saved });
});

test("EditableTable cell identities and drafts follow row IDs and column keys through a patch", async () => {
  const { send, select, canvas, state } = await plugin();
  const item = '{type: "text", key: "item", header: "Item"}';
  const count = '{type: "number", key: "count", header: "Count"}';
  await send({ type: "render", theme: "light", source: `
root = EditableTable("stock", [${item}, ${count}], [{id: "oak", values: ["Oak", 2]}, {id: "pine", values: ["Pine", 5]}])
` });
  const grid = layer(canvas(), "root").children[0];
  if (grid?.type !== "FRAME") throw new Error("Expected table grid");
  const column = grid.children[1];
  if (column?.type !== "FRAME") throw new Error("Expected number column");
  const pine = column.children[2];
  const session = state().session!;
  await select(pine);
  await send({ type: "edit-field", session, field: state().fields[0].id, value: "9" });
  await send({ type: "apply-patch", session, source: `
root = EditableTable("stock", [${count}, ${item}], [{id: "pine", values: [5, "Pine"]}, {id: "oak", values: [2, "Oak"]}])
` });
  expect(grid.children[0]).toBe(column);
  expect(column.children[1]).toBe(pine);
  expect(state().fields[0]).toMatchObject({ label: "stock · pine · Count", value: "9" });
  expect(serialize([pine])).toContain('"9"');
});

test("offline workspace edits save and refresh the submitted report before resetting the draft", async () => {
  const { events, send, canvas, state, select, figma } = await plugin();
  const provider = (await import("../src/plugin-config")).pluginLibrary.getToolProvider();
  if (!("get_workspace_preferences" in provider)) throw new Error("Missing offline workspace tools");
  const read = vi.spyOn(provider, "get_workspace_preferences");
  const write = vi.spyOn(provider, "save_workspace_preferences");
  const form = recordings.find(({ id }) => id === "form")!;
  await send({ type: "render", source: form.trace.map(([, chunk]) => chunk).join(""), theme: "light" });
  const original = canvas();
  await vi.waitFor(() => expect(state().tools).toEqual([]));
  expect(read).toHaveBeenCalledTimes(1);
  const report = layer(canvas(), "savedReport");
  expect(serialize([report])).toContain("No preferences saved yet");
  const initialNodes = figma.stats.created - figma.stats.removed;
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
  expect(state().fields.find(({ id }) => id === field.id)?.error).toContain("required");
  expect(state().state.$saved).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  await send({ type: "edit-field", session, field: field.id, value: "New Workspace" });
  await select();
  await select(save);
  await vi.waitFor(() => expect(state().state.$saved).toBe(true));
  expect(confirmation.visible).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][0]).toEqual({
    name: "New Workspace", cadence: "monthly", subscriptions: { summary: true, releases: true },
  });
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.invocationCallOrder[1]).toBeGreaterThan(write.mock.invocationCallOrder[0]);
  const submitted = "Last saved: New Workspace · monthly · Project summary · Release notes";
  await vi.waitFor(() => expect(serialize([report])).toContain(submitted));
  await select(reset);
  expect(serialize([layer(canvas(), "savedReport")])).toContain(submitted);
  expect(events.filter((event) => event.type === "status" && event.error)).toEqual([]);
  expect(state().state).toMatchObject({
    $workspace: "Design Studio", $cadence: "weekly", $subscriptions: { summary: true, releases: false }, $saved: false,
  });
  expect(canvas()).toBe(original);
  expect(layer(canvas(), "monthly")).toBe(monthly);
  expect(figma.stats.created - figma.stats.removed).toBe(initialNodes);
});

test("built-in binding write-back uses registered property metadata independently of the prompt signature", async () => {
  const { send, canvas, state } = await plugin((library) => {
    const input = library.toSpec().components.Input;
    expect(input.signature).toContain("$binding<string>");
    input.signature = input.signature.replace("$binding<string>", "string");
  });
  const source = `
$name = "Ada"
root = Stack([TextContent("Current: " + $name), field])
field = Input("Name", null, null, null, $name)
`;
  await send({ type: "render", theme: "light", source });
  const { session, fields: [name] } = state();
  expect(name.value).toBe("Ada");
  await send({ type: "edit-field", session: session!, field: name.id, value: "Atlas" });
  expect(state().state).toEqual({ $name: "Atlas" });
  expect(serialize([canvas()])).toContain("Current: Atlas");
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
  await send({ type: "stream-start", id: 1, theme: "dark" });
  await send({ type: "stream-preview", id: 1, root: createProgramStream().push(source).root });
  const [intro, details] = [layer(canvas(), "intro"), layer(canvas(), "details")];
  expect(intro.visible).toBe(true);
  expect(details.visible).toBe(false);
  await send({ type: "stream-end", id: 1, source, outcome: "complete" });
  expect(layer(canvas(), "intro")).toBe(intro);
  expect(layer(canvas(), "details")).toBe(details);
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
  await send({ type: "apply-patch", session: state().session!, source: "tabs = Tabs([first])" });
  expect(intro.visible).toBe(true);
  await select(layer(canvas(), "follow"));
  expect(events.filter((event) => event.type === "to-assistant").at(-1)?.action.formState).toEqual({});
});

test("selecting a follow-up emits its text and current form values once", async () => {
  const { send, select, events, state, canvas } = await plugin();
  const source = `root = Form("survey", Buttons([FollowUpBlock([suggestion])]), [FormControl("Note", Input("note"))])
suggestion = FollowUpItem("Explain the results")`;
  await send({ type: "render", source, theme: "light" });
  const { session, fields: [note] } = state();
  await send({ type: "edit-field", session: session!, field: note.id, value: "Show regional results" });
  const suggestion = layer(canvas(), "suggestion");
  await select(suggestion);
  await select(suggestion.children[0]);
  expect(events.filter((message) => message.type === "to-assistant")).toEqual([{
    type: "to-assistant",
    action: {
      source, text: "Explain the results", context: undefined,
      formName: "survey",
      formState: { survey: { note: { componentType: "input", value: "Show regional results" } } },
    },
  }]);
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

test.each(["paste", "stream"])("%s after reopening avoids previous canvases and preserves edits", async (mode) => {
  const { figma, send } = await plugin();
  const previous = figma.createFrame();
  previous.setPluginData("openuiCanvas", "1");
  previous.name = "User-edited dashboard";
  previous.x = 100;
  previous.y = -40;
  previous.resize(804, 702);
  const older = figma.createFrame();
  older.setPluginData("openuiCanvas", "1");
  const page = figma.currentPage;
  const original = serialize(page.children);
  const source = 'root = TextContent("Ready")';
  await send({ type: "render", source: "invalid", theme: "light" });
  expect(serialize(page.children)).toBe(original);
  if (mode === "stream") {
    await send({ type: "stream-start", id: 1, theme: "light" });
    await send({ type: "stream-preview", id: 1, root: createProgramStream().push(source).root });
    expect(page.children[2]).toMatchObject({ x: 936, y: -40 });
    await send({ type: "stream-end", id: 1, outcome: "complete", source });
  } else {
    await send({ type: "render", source, theme: "light" });
  }
  const current = page.children[2];
  expect(current).toMatchObject({ x: 936, y: -40 });
  await send({ type: "render", source, theme: "dark" });
  expect(page.children).toEqual([previous, older, current]);
  expect(serialize(page.children.slice(0, 2))).toBe(original);
  expect(serialize([current])).toContain("Ready");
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
  expect(layers.some((node) => !!node.getPluginData("imageId"))).toBe(true);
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

test("broken setup reports the registration path and cause until a clean startup", async () => {
  const broken = await plugin(library => library.registerComponent("InventorySlot", {
    signature: "InventorySlot(item: string)",
    description: "Display an inventory item.",
    schema: { type: "object", properties: { item: { type: "invalid" } }, required: ["item"] },
    builder: ({ render }) => render([]),
  }), true);
  const hello = { type: "render", theme: "light", source: 'root = TextContent("Hello")' } as const;
  await broken.send({ type: "get-settings" });
  await broken.send(hello);
  const message = expect.stringMatching(/InventorySlot\.schema\.properties\.item\.type.*Expected .*type/);
  expect(broken.notify).toHaveBeenCalledExactlyOnceWith(message, { error: true });
  expect(broken.events.filter(event => event.type === "diagnostics")).toMatchObject([
    { errors: [{ code: "runtime-error", message }] },
  ]);
  expect(broken.figma.currentPage.children).toHaveLength(0);

  const clean = await plugin();
  await clean.send(hello);
  expect(clean.notify).not.toHaveBeenCalled();
  expect(serialize([clean.canvas()])).toContain("Hello");
  expect(clean.events.filter(event => event.type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [] });
});

test("registered components stream, retain native layers, and activate their actions", async () => {
  const { send, events, canvas, figma, select } = await plugin((library) => library.registerComponent("Stamp", {
    signature: "Stamp(title: string, children: Component[], action?: ActionExpression)",
    description: "A titled block for release notes.",
    schema: {
      type: "object",
      properties: {
        title: { type: "string" }, children: { type: "array", items: {} },
        action: { $ref: "#/$defs/ActionExpression" },
      },
      required: ["title", "children"],
    },
    builder: ({ render, caption, slot, palette }) =>
      render([...caption("title", { bold: true }), ...slot("children")], { fill: palette.raised }),
  }));
  await send({ type: "get-settings" });
  const spec = events.find((message) => message.type === "library")!.spec;
  expect(promptForLibrary(spec)).toContain("Stamp(title: string, children: Component[], action?: ActionExpression)");
  expect(spec.components.Stamp.description).toBe("A titled block for release notes.");
  expect(spec.schema.$defs?.Stamp.required).toEqual(["title", "children"]);

  const source = 'root = Stack([stamp])\nstamp = Stamp("Release", [Stamp("Nested", [TextContent("Details")])], @OpenUrl("https://example.org/release"))';
  const parser = createProgramStream(spec);
  await send({ type: "stream-start", id: 12, theme: "light" });
  await send({ type: "stream-preview", id: 12, root: parser.push(source).root! });
  const stamp = layer(canvas(), "stamp");
  const nested = stamp.children[1];
  expect(nested.type).toBe("FRAME");
  expect(serialize([stamp])).toContain("Details");

  await send({ type: "stream-end", id: 12, source, outcome: "complete" });
  expect(layer(canvas(), "stamp")).toBe(stamp);
  expect(stamp.children[1]).toBe(nested);
  expect(stamp.children[0]).toMatchObject({ type: "TEXT", characters: "Release" });
  expect(events).toContainEqual(expect.objectContaining({ type: "status", error: false, id: 12 }));
  await select(stamp.children[0]);
  expect(figma.openedUrls).toEqual(["https://example.org/release"]);
});

test("registered actions dispatch validated named parameters and live form state", async () => {
  const handle = vi.fn();
  const { send, events, canvas, state, select } = await plugin((library) => library.registerAction("RecordResult", {
    signature: "RecordResult(score: number)",
    description: "Send a score to the host.",
    params: { type: "object", properties: { score: { type: "number" } }, required: ["score"] },
    handle,
  }));
  await send({ type: "get-settings" });
  const spec = events.find((message) => message.type === "library")!.spec;
  expect(promptForLibrary(spec)).toContain("@RecordResult(score: number)");
  expect(spec.actions?.RecordResult.signature).toBe("RecordResult(score: number)");
  const source = `root = Stack([entry])
entry = Form("scoreForm", Buttons([submit]), [FormControl("Note", Input("note"))])
submit = Button("Record", Action([@RecordResult(42)]))`;
  await send({ type: "render", theme: "light", source });
  const { session, fields: [note] } = state();
  await send({ type: "edit-field", session: session!, field: note.id, value: "updated" });
  await select(layer(canvas(), "submit"));
  expect(handle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "RecordResult", params: { score: 42 }, formName: "scoreForm",
    formState: { scoreForm: { note: { componentType: "input", value: "updated" } } },
  }));
});

test("registered functions run in preview and report runtime diagnostics when the stream completes", async () => {
  const { send, events, canvas } = await plugin((library) => library.registerFunction("Upper", {
    signature: "Upper(value: string) → string",
    description: "Convert text to uppercase.",
    params: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    returns: { type: "string" },
    fn: ({ value }) => {
      if (value === "explode") throw new Error("Upper is unavailable");
      return String(value).toUpperCase();
    },
  }));
  const { pluginLibrary } = await import("../src/plugin-config");
  await send({ type: "get-settings" });
  const spec = events.find((message) => message.type === "library")!.spec;
  expect(promptForLibrary(spec)).toContain("@Upper(value: string) → string");
  const source = `$value = 42
root = Stack([good, wrong, broken])
good = TextContent(@Upper("preview and live"))
wrong = TextContent("Typed " + @Upper($value))
broken = TextContent("Thrown " + @Upper("explode"))
`;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  async function* tokens() {
    yield source;
    await paused;
  }
  const messages: PanelMessage[] = [];
  const replay = streamProgram(15, "light", tokens(), new AbortController(), (message) => messages.push(message),
    { spec, functions: pluginLibrary.getFunctionImplementations() });
  const expected = [
    expect.objectContaining({ code: "runtime-error", statementId: "wrong", message: expect.stringMatching(/expects string.*number/) }),
    expect.objectContaining({ code: "runtime-error", statementId: "broken", message: expect.stringContaining("@Upper threw: Upper is unavailable") }),
  ];
  try {
    await vi.waitFor(() => expect(messages.some(({ type }) => type === "stream-preview")).toBe(true));
    for (const message of messages.splice(0)) await send(message);
    expect(serialize([layer(canvas(), "good")])).toContain("PREVIEW AND LIVE");
    expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [] });
  } finally {
    release();
    await replay;
  }
  for (const message of messages) await send(message);
  expect(serialize([layer(canvas(), "good")])).toContain("PREVIEW AND LIVE");
  expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toMatchObject({ errors: expected });
});

test("a builder failure retains its native layers while siblings update and the panel reports the component", async () => {
  const { send, events, canvas, state, figma } = await plugin((library) => library.registerComponent("Fragile", {
    signature: "Fragile(text: string)",
    description: "A test component with a recoverable builder failure.",
    schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    builder: ({ name, caption, render }) => {
      if (name("text") === "Throw") throw new Error("Builder failed");
      return render(caption("text"));
    },
  }));
  const source = (value: string, label: string) => `root = Stack([fragile, sibling])
fragile = Fragile("${value}")
sibling = TextContent("${label}")
`;
  await send({ type: "render", source: source("Last good", "Before"), theme: "light" });
  const fragile = layer(canvas(), "fragile");
  const caption = fragile.children[0];
  const sibling = layer(canvas(), "sibling");
  const expected = {
    source: "runtime", code: "render-error", component: "Fragile", statementId: "fragile",
    message: "Component Fragile render failed: Builder failed",
  };
  await send({ type: "get-settings" });
  const spec = events.find((message) => message.type === "library")!.spec;
  const failed = source("Throw", "During failure");
  await send({ type: "stream-start", id: 18, theme: "light" });
  await send({ type: "stream-preview", id: 18, root: createProgramStream(spec).push(source("Preview good", "Preview")).root });
  const staged = figma.currentPage.children.at(-1);
  if (staged?.type !== "FRAME") throw new Error("Expected a preview frame");
  const stagedFragile = layer(staged, "fragile");
  await send({ type: "stream-preview", id: 18, root: createProgramStream(spec).push(failed).root });
  expect(events.at(-1)).toEqual({ type: "diagnostics", errors: [expected] });
  expect(serialize([staged])).toContain("During failure");
  expect(serialize([sibling])).toContain("Before");
  expect(layer(staged, "fragile")).toBe(stagedFragile);
  expect(serialize([stagedFragile])).toContain("Preview good");
  expect(layer(canvas(), "fragile")).toBe(fragile);
  expect(fragile.children[0]).toBe(caption);
  await send({ type: "stream-end", id: 18, source: failed, outcome: "complete" });
  expect(staged.removed).toBe(true);
  expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [expected] });
  expect(layer(canvas(), "sibling")).toBe(sibling);
  expect(serialize([fragile])).toContain("Last good");

  await send({ type: "apply-patch", session: state().session!, source: 'fragile = Fragile("Recovered")' });
  expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [] });
  expect(layer(canvas(), "fragile")).toBe(fragile);
  expect(fragile.children[0]).toBe(caption);
  expect(serialize([fragile])).toContain("Recovered");

  const previousRoot = layer(canvas(), "root");
  const replacement = { type: "render", theme: "light", source: 'root = Fragile("Throw")' } as const;
  const start = events.length;
  await send(replacement);
  await send(replacement);
  expect(layer(canvas(), "root")).toBe(previousRoot);
  expect(layer(canvas(), "fragile")).toBe(fragile);
  expect(layer(canvas(), "sibling")).toBe(sibling);
  expect(serialize([previousRoot])).toContain("Recovered");
  expect(events.slice(start).filter(event => event.type === "diagnostics")).toEqual([
    { type: "diagnostics", errors: [{ ...expected, statementId: "root" }] },
  ]);
  await send({ ...replacement, source: 'root = Fragile("Repaired")' });
  expect(serialize([canvas()])).toContain("Repaired");
  expect(events.filter(event => event.type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [] });
});

test("the panel receives diagnostic codes, statement IDs and hints during previews and after finalization", async () => {
  const { send, events, canvas } = await plugin();
  const source = 'root = Stack([valid, wrong])\nvalid = TextContent("Retained")\nwrong = BadWidget()';
  const parser = createProgramStream();
  await send({ type: "stream-start", id: 5, theme: "light" });
  const { root, errors } = parser.push(source + "\n");
  await send({ type: "stream-preview", id: 5, root, diagnostics: errors });
  const diagnostic = expect.objectContaining({
    code: "unknown-component", statementId: "wrong", hint: expect.any(String),
  });
  const latest = () => events.filter((message) => message.type === "diagnostics").at(-1)?.errors;
  expect(latest()).toContainEqual(diagnostic);
  const retained = layer(canvas(), "valid");
  await send({ type: "stream-end", id: 5, source, outcome: "complete" });
  expect(latest()).toContainEqual(diagnostic);
  expect(events.filter((message) => message.type === "diagnostics" && message.errors.length)).toHaveLength(1);
  expect(layer(canvas(), "valid")).toBe(retained);
  await send({ type: "render", theme: "light", source: 'root = Stack([valid])\nvalid = TextContent("Retained")' });
  expect(latest()).toEqual([]);
});

test("forward references keep sign-up previews quiet and a persistent paste error is published once", async () => {
  const { send, events, canvas } = await plugin();
  const lines = [
    "root = Stack([title, form])",
    'title = TextContent("Sign up", "large-heavy")',
    'form = Form("signup", actions, [nameField, emailField])',
    'nameField = FormControl("Name", Input("name", "Your name", "text", {required: true}))',
    'emailField = FormControl("Email", Input("email", "you@example.com", "email", {required: true, email: true}))',
    'actions = Buttons([submitBtn, cancelBtn], "row")',
    'submitBtn = Button("Submit", @ToAssistant("Sign me up"), "primary")',
    'cancelBtn = Button("Cancel", @ToAssistant("Cancel sign up"), "secondary")',
  ];
  const diagnostics = () => events.filter((message) => message.type === "diagnostics");
  const parser = createProgramStream();
  await send({ type: "stream-start", id: 27, theme: "light" });
  for (const line of lines) {
    const { root, errors } = parser.push(line + "\n");
    await send({ type: "stream-preview", id: 27, root, diagnostics: errors });
  }
  await send({ type: "stream-end", id: 27, source: lines.join("\n"), outcome: "complete" });
  expect(diagnostics()).toEqual([{ type: "diagnostics", errors: [] }]);
  expect(serialize([canvas()])).toContain("Sign up");

  await send({ type: "render", theme: "light", source: 'root = Stack([TextContent("Kept"), BadWidget()])' });
  await send({ type: "get-settings" });
  expect(diagnostics()).toHaveLength(2);
  expect(diagnostics()[1].errors).toEqual([expect.objectContaining({ code: "unknown-component" })]);
  expect(serialize([canvas()])).toContain("Kept");
});

test.each([true, false])("the panel waits for stream completion to report a missing root (root arrives: %s)", async (completeRoot) => {
  const { send, events, canvas } = await plugin();
  const received: Promise<void>[] = [];
  let advance!: () => void;
  const gate = new Promise<void>((resolve) => { advance = resolve; });
  async function* tokens() {
    yield 'message = TextContent("Head")\n';
    await gate;
    if (completeRoot) yield "root = Stack([message])";
  }
  const replay = streamProgram(25, "light", tokens(), new AbortController(), (message) => {
    received.push(send(message));
  });
  const diagnostics = () => events.filter((message) => message.type === "diagnostics");
  try {
    await vi.waitFor(() => expect(received).toHaveLength(2));
    await Promise.all(received);
    expect(diagnostics().every(({ errors }) => !errors.length)).toBe(true);
  } finally {
    advance();
    await replay;
    await Promise.all(received);
  }
  if (completeRoot) {
    expect(serialize([canvas()])).toContain("Head");
    expect(diagnostics().every(({ errors }) => !errors.length)).toBe(true);
  } else {
    expect(diagnostics().at(-1)?.errors).toContainEqual(expect.objectContaining({ code: "no-root" }));
  }
});

test("the panel defers enum diagnostics but still reports scalar type mismatches in preview", async () => {
  const { send, events, canvas } = await plugin();
  const source = `root = Stack([size, scalar])
size = TextContent("Still visible", "enormous")
scalar = TextContent(42)
`;
  const parser = createProgramStream();
  await send({ type: "stream-start", id: 28, theme: "light" });
  const { root, errors } = parser.push(source);
  await send({ type: "stream-preview", id: 28, root, diagnostics: errors });
  const diagnostics = () => events.filter((message) => message.type === "diagnostics").at(-1)?.errors ?? [];
  expect(diagnostics()).toEqual([expect.objectContaining({ code: "type-mismatch", statementId: "scalar" })]);
  expect(serialize([canvas()])).toContain("Still visible");
  await send({ type: "stream-end", id: 28, source, outcome: "complete" });
  expect(diagnostics()).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "type-mismatch", statementId: "size" }),
    expect.objectContaining({ code: "type-mismatch", statementId: "scalar" }),
  ]));
});

test("only an enclosing form blocks submission and standalone field data reaches page actions", async () => {
  const { send, events, canvas, select, state } = await plugin();
  const fields = `required = Input("Required", null, null, {required: true})
note = Input("Note")
submit = Button("Send", @ToAssistant("Submit"))`;
  const replies = () => events.filter((message) => message.type === "to-assistant");
  await send({ type: "render", theme: "light", source: `root = Stack([required, note, submit])\n${fields}` });
  const note = state().fields.find(({ label }) => label === "Note")!;
  await send({ type: "edit-field", session: state().session!, field: note.id, value: "Page data" });
  await select(layer(canvas(), "submit"));
  expect(replies()).toHaveLength(1);
  expect(replies()[0]?.action.formState).toMatchObject({ Note: { value: "Page data" } });
  expect(state().fields.find(({ label }) => label === "Required")?.error).toBeUndefined();

  await send({ type: "render", theme: "light", source: `
root = Form("demo", Buttons([submit]), [FormControl("Required", required), FormControl("Note", note)])
${fields}` });
  await select(layer(canvas(), "submit"));
  expect(replies()).toHaveLength(1);
  expect(state().fields.find(({ label }) => label === "Required")?.error).toContain("required");
});

test("all nine field rules block the current form and show errors on canvas and panel", async () => {
  const { send, events, canvas, state, select } = await plugin();
  const checks = [
    ["required: true", "", "ok", "required"],
    ["email: true", "a@b", "a@b.co", "valid email"],
    ["url: true", "mailto:a@b.co", "https://example.com/", "valid URL"],
    ["numeric: true", "abc", "12abc", "Must be a number"],
    ["minLength: 2", "x", "xy", "at least 2 characters"],
    ["maxLength: 3", "long", "yes", "no more than 3 characters"],
    ["min: 3", "2", "3", "at least 3"],
    ["max: 5", "6", "5", "no more than 5"],
    ['pattern: "^[A-Z]+$"', "aB", "AB", "Invalid format"],
  ];
  const declarations = checks.map(([rule], index) => `field${index} = Input("f${index}", null, null, {${rule}})`);
  const controls = checks.map((_, index) => `FormControl("Field ${index}", field${index})`);
  await send({ type: "render", theme: "light", source: [
    "root = Stack([form, unrelated])",
    `form = Form("demo", Buttons([submit]), [${controls.join(", ")}])`,
    'submit = Button("Send", @ToAssistant("Submit"))',
    'unrelated = Form("other", Buttons([]), [FormControl("Other", Input("missing", null, null, {required: true}))])',
    ...declarations,
  ].join("\n") });
  const session = state().session!;
  const submit = layer(canvas(), "submit");
  const originalField = layer(canvas(), "field0");
  const edit = async (index: number, value: string) => {
    const field = state().fields.find(({ label }) => label === `Field ${index}`)!;
    await send({ type: "edit-field", session, field: field.id, value });
  };
  expect(state().fields.every(({ error }) => !error)).toBe(true);
  for (const [index, [, invalid]] of checks.entries()) {
    if (invalid) await edit(index, invalid);
  }
  await select(submit);
  expect(events.some(({ type }) => type === "to-assistant")).toBe(false);
  for (const [index, [, , , message]] of checks.entries()) {
    expect(state().fields[index].error).toContain(message);
    expect(serialize([layer(canvas(), `field${index}`)])).toContain(message);
  }

  for (const [index, [, , valid]] of checks.entries()) await edit(index, valid);
  expect(state().fields.every(({ error }) => !error)).toBe(true);
  expect(layer(canvas(), "field0")).toBe(originalField);
  await select();
  await select(submit);
  expect(events).toContainEqual(expect.objectContaining({ type: "to-assistant" }));
});

test.each(["failed", "cancelled"] as const)("a %s stream never invokes tools from the partial program", async (outcome) => {
  const load = vi.fn(async () => 72);
  const { send, events, figma, canvas, state, select } = await plugin((library) => library.setToolProvider({ load }));
  const partial = `root = Stack([summary, retry])
data = Query("load", {}, 0)
summary = TextContent("Read " + data)
retry = Button("Load", Action([@Run(data)]))`;
  const { root } = createProgramStream().push(partial);

  async function stopStream(id: number) {
    await send({ type: "stream-start", id, theme: "light" });
    await send({ type: "stream-preview", id, root });
    expect(serialize(figma.currentPage.children)).toContain("Read 0");
    const staged = figma.currentPage.children.at(-1);
    if (staged?.type !== "FRAME") throw new Error("Expected a preview frame");
    await select(layer(staged, "retry"));
    await send({ type: "stream-end", id, source: partial, outcome });
    expect(staged.removed).toBe(true);
    expect(events).toContainEqual({ type: "stream-finished", id });
    expect(load).not.toHaveBeenCalled();
  }

  await stopStream(1);
  expect(state().session).toBeNull();
  expect(figma.currentPage.children).toEqual([]);

  const committed = 'root = TextContent("Committed")';
  await send({ type: "render", theme: "dark", source: committed });
  const session = state().session;
  expect(session).not.toBeNull();
  await stopStream(2);
  expect(state()).toMatchObject({ session, source: committed, theme: "dark" });
  expect(serialize(figma.currentPage.children)).toContain("Committed");
});

test.each(["cancelled", "failed", "complete"] as const)("a %s replacement preserves a manually edited child if it cannot commit", async (outcome) => {
  const { send, canvas, state, figma } = await plugin();
  const source = 'root = Stack([title])\ntitle = TextContent("Original")';
  await send({ type: "render", theme: "light", source });
  const original = canvas();
  const title = layer(original, "title");
  const edited = title.children[0];
  if (edited?.type !== "TEXT") throw new Error("Expected editable native text");
  edited.characters = "Designer edit";
  edited.fontSize = 24;
  edited.fills = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }];
  const before = serialize([original]);
  const session = state().session;
  await send({ type: "stream-start", id: 23, theme: "dark" });
  const partial = 'root = Stack([card])\ncard = Card([TextContent("Replacement preview")])';
  await send({ type: "stream-preview", id: 23, root: createProgramStream().push(partial).root });
  const staged = figma.currentPage.children[1];
  expect(serialize([staged])).toContain("Replacement preview");
  expect(serialize([original])).toBe(before);

  await send({ type: "stream-end", id: 23, source: "root = BadWidget()", outcome });
  expect(staged.removed).toBe(true);
  expect(figma.currentPage.children).toEqual([original]);
  expect(layer(original, "title")).toBe(title);
  expect(title.children[0]).toBe(edited);
  expect(edited.removed).toBe(false);
  expect(serialize([original])).toBe(before);
  expect(state()).toMatchObject({ session, source, theme: "light" });
});

test("a successful form mutation and reset leave an empty required field ready for the next submission", async () => {
  const create = vi.fn(async () => ({ id: 1 }));
  const { send, canvas, state, select } = await plugin((library) => library.setToolProvider({ create }));
  await send({ type: "render", theme: "light", source: `
$title = ""
root = Form("ticket", Buttons([submit]), [FormControl("Title", title)])
title = Input("title", null, "text", {required: true}, $title)
createTicket = Mutation("create", {title: $title})
submit = Button("Create", Action([@Run(createTicket), @Reset($title)]))
` });
  const submit = layer(canvas(), "submit");
  await select(submit);
  expect(state().fields[0].error).toContain("required");
  expect(create).not.toHaveBeenCalled();

  await send({ type: "edit-field", session: state().session!, field: state().fields[0].id, value: "Ship" });
  await select();
  await select(submit);
  await vi.waitFor(() => expect(state().fields[0].value).toBe(""));
  expect(create).toHaveBeenCalledOnce();
  expect(state().fields[0].error).toBeUndefined();
  expect(serialize([layer(canvas(), "title")])).not.toContain("This field is required");

  await select();
  await select(submit);
  expect(state().fields[0].error).toContain("required");
  expect(create).toHaveBeenCalledOnce();
});

test("a host failure painting the final replacement leaves the committed canvas intact", async () => {
  const { send, canvas, state, events, figma } = await plugin();
  const source = 'root = Stack([title])\ntitle = TextContent("Keep me")';
  await send({ type: "render", theme: "light", source });
  const original = canvas();
  const title = layer(original, "title");
  const session = state().session;
  await send({ type: "stream-start", id: 24, theme: "light" });
  const partial = 'root = Stack([newTitle])\nnewTitle = TextContent("Preview title")';
  await send({ type: "stream-preview", id: 24, root: createProgramStream().push(partial).root });
  const createText = vi.spyOn(figma, "createText").mockImplementationOnce(() => { throw new Error("Host rejected a text layer."); });
  await send({ type: "stream-end", id: 24, source: partial + '\nroot = Stack([newTitle, TextContent("Final")])', outcome: "complete" });
  expect(createText).toHaveBeenCalled();
  expect(figma.currentPage.children).toEqual([original]);
  expect(layer(original, "title")).toBe(title);
  expect(state()).toMatchObject({ session, source });
  expect(events.filter((message) => message.type === "status").at(-1)).toMatchObject({ error: true, text: "Host rejected a text layer." });
});

test("a failed manual patch preserves native edits, source and the previous button action", async () => {
  const { send, canvas, state, events, figma, select } = await plugin();
  const source = 'root = Stack([title, link])\ntitle = TextContent("Original")\nlink = Button("Open", @OpenUrl("https://example.com/old"))';
  const patch = 'root = Stack([title, inserted, link])\ntitle = TextContent("Updated")\ninserted = TextContent("New layer")\nlink = Button("Open", @OpenUrl("https://example.com/new"))';
  await send({ type: "render", theme: "light", source });
  const session = state().session!;
  const original = canvas();
  const link = layer(original, "link");
  const title = layer(original, "title").children[0];
  if (title?.type !== "TEXT") throw new Error("Expected an editable title");
  title.characters = "Designer title";
  title.fontSize = 24;
  const before = serialize([original]);
  const createText = vi.spyOn(figma, "createText").mockImplementationOnce(() => {
    throw new Error("Host rejected a text layer.");
  });

  await send({ type: "apply-patch", session, source: patch });
  expect(createText).toHaveBeenCalled();
  expect(state()).toMatchObject({ session, source });
  expect(figma.currentPage.children).toEqual([original]);
  expect(serialize([original])).toBe(before);
  expect(layer(original, "title").children[0]).toBe(title);
  expect(events.filter(({ type }) => type === "status").at(-1)).toMatchObject({ error: true, text: "Host rejected a text layer." });
  await select(link);
  expect(figma.openedUrls).toEqual(["https://example.com/old"]);
  expect(state().source).toBe(source);

  await send({ type: "apply-patch", session, source: patch });
  expect(state().source).toBe('root = Stack([title, inserted, link])\ntitle = TextContent("Updated")\nlink = Button("Open", @OpenUrl("https://example.com/new"))\ninserted = TextContent("New layer")');
  expect(layer(original, "link")).toBe(link);
  expect(serialize([original])).toContain("New layer");
  await select();
  await select(link);
  expect(figma.openedUrls).toEqual(["https://example.com/old", "https://example.com/new"]);
});

test("growing a bare string retains its text layer as a preceding reference resolves", async () => {
  const { send, canvas } = await plugin();
  const parser = createProgramStream();
  await send({ type: "stream-start", id: 29, theme: "light" });
  const words = ["s", "str", "string"];
  const chunks = ['root = Stack([earlier, "s', "tr", "ing", '"])\nearlier = TextContent("Earlier")'];
  const preview = (chunk: string) => send({ type: "stream-preview", id: 29, root: parser.push(chunk).root });
  await preview(chunks[0]);
  const root = layer(canvas(), "root");
  const original = root.children[0];
  if (original?.type !== "TEXT") throw new Error("Expected a bare text layer");
  expect(original.characters).toBe(words[0]);
  for (let i = 1; i < words.length; i++) {
    await preview(chunks[i]);
    expect(root.children[0]).toBe(original);
    expect(original.characters).toBe(words[i]);
  }
  await preview(chunks[3]);
  expect(root.children[1]).toBe(original);
  await send({ type: "stream-end", id: 29, source: chunks.join(""), outcome: "complete" });
  expect(layer(canvas(), "root").children[1]).toBe(original);
});

test.each(["complete", "cancelled"] as const)("a slow paint leaves at most one pending preview before %s", async (outcome) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    const { send, canvas, events, figma } = await plugin();
    const loadFont = figma.loadFontAsync.bind(figma);
    vi.spyOn(figma, "loadFontAsync").mockImplementation(async (font) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await loadFont(font);
    });
    const source = (caption: string) => `root = Stack([TextContent("${caption}")])`;
    const preview = (caption: string) => send({ type: "stream-preview", id: 26, root: createProgramStream().push(source(caption)).root });
    await send({ type: "stream-start", id: 26, theme: "light" });
    const first = preview("First visible");
    const firstVisible = first.then(() => ({ text: serialize([canvas()]), at: Date.now() }));
    await vi.advanceTimersByTimeAsync(100);
    expect(figma.currentPage.children).toHaveLength(0);

    const burst = Array.from({ length: 40 }, (_, index) => preview(`Preview ${index}`));
    expect(new Set(burst).size).toBe(1);
    expect(burst[0]).not.toBe(first);
    const latestVisible = burst[0].then(() => serialize(figma.currentPage.children));
    const endAt = Date.now();
    const finished = send({ type: "stream-end", id: 26, source: source("Final"), outcome }).then(() => Date.now());
    await vi.advanceTimersByTimeAsync(150);
    expect(await firstVisible).toMatchObject({ text: expect.stringContaining("First visible"), at: 250 });
    expect(events.filter(({ type }) => type === "stream-finished")).toEqual([{ type: "stream-finished", id: 26 }]);
    if (outcome === "complete") {
      expect(await latestVisible).toContain("Preview 39");
      const streamed = serialize([canvas()]);
      expect(streamed).toContain("Final");
      await send({ type: "render", theme: "light", source: source("Final") });
      expect(serialize([canvas()])).toBe(streamed);
    } else {
      expect(await latestVisible).not.toContain("Preview 39");
      expect((await finished) - endAt).toBe(150);
      expect(figma.currentPage.children).toHaveLength(0);
    }
    await send({ type: "get-settings" });
  } finally {
    vi.useRealTimers();
  }
});

test("queries and mutations publish loading and retry on both plugin surfaces", async () => {
  function delayedTool() {
    const calls: {
      args: Record<string, unknown>;
      finish: (value: unknown) => void;
      fail: (error: Error) => void;
    }[] = [];
    const run = (args: Record<string, unknown>) => new Promise<unknown>((finish, fail) => calls.push({ args, finish, fail }));
    return { calls, run };
  }

  const read = delayedTool();
  const write = delayedTool();
  const descriptor = { name: "load_report", inputSchema: { type: "object" }, outputSchema: { type: "string" } };
  const { send, events, canvas, state, select } = await plugin((library) =>
    library.setToolProvider({ load_report: read.run, save_report: write.run }, [descriptor]));
  await send({ type: "get-settings" });
  const library = events.find((message) => message.type === "library")!;
  expect(library.tools).toEqual([descriptor]);
  expect(promptForLibrary(library.spec, { tools: library.tools })).toContain("load_report");

  const source = `$saved = false
root = Stack([summary, save, outcome])
report = Query("load_report", {}, "Fallback")
record = Mutation("save_report", {value: report})
summary = TextContent(report)
save = Button("Save", Action([@Run(record), @Set($saved, true)]))
outcome = TextContent("Mutation " + record.status)`;
  await send({ type: "stream-start", id: 20, theme: "light" });
  const { root } = createProgramStream().push(source);
  await send({ type: "stream-preview", id: 20, root });
  expect(read.calls).toHaveLength(0);
  expect(write.calls).toHaveLength(0);
  const summary = layer(canvas(), "summary");
  await send({ type: "stream-end", id: 20, source, outcome: "complete" });
  expect(read.calls).toHaveLength(1);
  expect(state().tools).toContainEqual({ id: "report", kind: "Query", status: "loading" });
  expect(serialize([canvas()])).toContain("Query report · Loading");
  expect(serialize([summary])).toContain("Fallback");

  const failure = new Error("Report unavailable");
  const diagnostic = vi.spyOn(console, "error").mockImplementationOnce(() => {});
  try {
    read.calls[0].fail(failure);
    await vi.waitFor(() => expect(state().tools).toContainEqual({
      id: "report", kind: "Query", status: "error", error: expect.stringContaining("Report unavailable"),
    }));
    expect(diagnostic.mock.calls).toEqual([['Query "load_report" failed:', failure]]);
  } finally {
    diagnostic.mockRestore();
  }
  const retry = canvas().children.find(({ name }) => name === "Retry Query report")!;
  await select(retry);
  expect(read.calls).toHaveLength(2);
  read.calls[1].finish("Fresh report");
  await vi.waitFor(() => expect(serialize([summary])).toContain("Fresh report"));
  expect(layer(canvas(), "summary")).toBe(summary);

  const save = layer(canvas(), "save");
  expect(write.calls).toHaveLength(0);
  await select(save);
  expect(write.calls[0].args).toEqual({ value: "Fresh report" });
  expect(state().tools).toContainEqual(expect.objectContaining({ id: "record", kind: "Mutation", status: "loading" }));
  expect(serialize([canvas()])).toContain("Mutation record · Loading");
  write.calls[0].fail(new Error("Write unavailable"));
  await vi.waitFor(() => expect(state().tools).toContainEqual(expect.objectContaining({
    id: "record", kind: "Mutation", status: "error", error: expect.stringContaining("Write unavailable"),
  })));
  expect(state().state.$saved).toBe(false);
  await send({ type: "retry-tool", session: state().session!, statement: "record" });
  expect(write.calls).toHaveLength(2);
  write.calls[1].finish({ ok: true });
  await vi.waitFor(() => expect(state().tools).toContainEqual(expect.objectContaining({
    id: "record", kind: "Mutation", status: "success",
  })));
  expect(serialize([canvas()])).toContain("Mutation success");
  expect(layer(canvas(), "save")).toBe(save);
  expect(events.filter((event) => event.type === "status").at(-1)).toMatchObject({ error: false });
});

test("completed patches merge into the live view and retain edited fields, query results and node IDs", async () => {
  const load = vi.fn(async () => "Cached result");
  const { send, events, canvas, state, select } = await plugin((library) =>
    library.setToolProvider({ load }));
  const initial = `Here is the starting UI.
\`\`\`openui
$note = "default"
root = Stack([summary, title, input, remove, next])
report = Query("load", {}, "Waiting")
summary = TextContent(report)
title = TextContent("Original title")
input = Input("Note", null, null, null, $note)
remove = TextContent("Remove this")
next = Button("Continue", @ToAssistant("Continue"))
\`\`\``;
  await send({ type: "render", theme: "dark", source: initial });
  const session = state().session!;
  await vi.waitFor(() => expect(serialize([canvas()])).toContain("Cached result"));
  const retained = canvas();
  const input = layer(retained, "input");
  const summary = layer(retained, "summary");
  const oldTitle = layer(retained, "title");
  const removed = layer(retained, "remove");
  await send({ type: "edit-field", session, field: state().fields[0].id, value: "Live value" });

  await send({ type: "stream-start", id: 32, theme: "dark", patchSession: session });
  await send({ type: "stream-preview", id: 32, root: createProgramStream().push('root = TextContent("Ignored preview")').root });
  expect(canvas()).toBe(retained);
  expect(serialize([oldTitle])).toContain("Original title");
  await send({ type: "stream-end", id: 32, source: 'title = TextContent("Unfinished turn")', outcome: "cancelled" });
  expect(state().session).toBe(session);
  expect(serialize([oldTitle])).toContain("Original title");

  const patch = 'Here are the changes.\n```openui\ntitle = TextContent("Updated title")\nremove = null\n$note = null\n```';
  await send({ type: "stream-start", id: 33, theme: "dark", patchSession: session });
  await send({ type: "stream-end", id: 33, source: patch, outcome: "complete" });
  expect(state().session).toBe(session);
  expect(state().state.$note).toBe("Live value");
  expect(canvas()).toBe(retained);
  expect(layer(retained, "input")).toBe(input);
  expect(layer(retained, "summary")).toBe(summary);
  expect(layer(retained, "title")).toBe(oldTitle);
  expect(removed.removed).toBe(true);
  expect(serialize([retained])).toContain("Updated title");
  expect(serialize([retained])).toContain("Cached result");
  expect(load).toHaveBeenCalledTimes(1);

  await send({
    type: "apply-patch", session,
    source: 'root = Stack([summary, input, title, next, appended])\nappended = TextContent("Manual patch")',
  });
  expect(layer(retained, "input")).toBe(input);
  expect(serialize([retained])).toContain("Manual patch");
  const merged = events.filter((event) => event.type === "program-source").at(-1)!.source;
  expect(merged).not.toMatch(/\$note\s*=|remove\s*=/);
  await select(layer(retained, "next"));
  expect(events).toContainEqual(expect.objectContaining({ type: "to-assistant", action: expect.objectContaining({ source: merged }) }));
});

test.each([false, true])("deleting the final entry removes the canvas and leaves the merged session patchable (streamed: %s)", async (streamed) => {
  const { send, events, canvas, state, figma } = await plugin();
  await send({ type: "render", theme: "light", source: 'root = TextContent("Delete me")' });
  const original = canvas();
  const unrelated = figma.createRectangle();
  const session = state().session!;
  if (streamed) {
    await send({ type: "stream-start", id: 40, theme: "light", patchSession: session });
    await send({ type: "stream-end", id: 40, source: 'Here is the patch.\n```openui\nroot = null\n```', outcome: "complete" });
  } else {
    await send({ type: "apply-patch", session, source: "root = null" });
  }
  expect(original.removed).toBe(true);
  expect(figma.currentPage.children).toEqual([unrelated]);
  expect(state()).toMatchObject({ session, source: "", fields: [], tools: [], state: {} });
  expect(events.filter(({ type }) => type === "program-source").at(-1)).toEqual({ type: "program-source", source: "" });
  expect(events.filter((message) => message.type === "status").at(-1)).toMatchObject({ text: "Patch applied.", error: false });
  await send({ type: "apply-patch", session, source: 'root = TextContent("old")\nroot = TextContent("Restored")\ngone = null' });
  expect(state().source).toBe('root = TextContent("Restored")');
  expect(state().session).toBe(session);
  expect(serialize(figma.currentPage.children)).toContain("Restored");
});

test("an invalid replacement leaves the live program and layers usable, and a query-driven root can wait for data", async () => {
  let finish!: (value: string) => void;
  const load = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
  const { send, events, canvas, state, select } = await plugin((library) => library.setToolProvider({ load }));
  const source = 'root = Stack([button])\nbutton = Button("Continue")';
  await send({ type: "render", theme: "light", source });
  const { session } = state();
  const original = canvas();
  const button = layer(original, "button");
  const tree = serialize([original]);
  const errors = () => events.filter((message) => message.type === "diagnostics").at(-1);

  await send({ type: "apply-patch", session: session!, source: "root = (" });
  expect(state()).toMatchObject({ session, source });
  expect(serialize([canvas()])).toBe(tree);
  expect(events.filter((message) => message.type === "status").at(-1)).toMatchObject({ error: true });

  await send({ type: "apply-patch", session: session!, source: "root = BadWidget()" });
  expect(errors()).toMatchObject({ errors: expect.arrayContaining([
    expect.objectContaining({ code: "unknown-component", component: "BadWidget", statementId: "root" }),
  ]) });
  expect(state()).toMatchObject({ session, source });
  expect(canvas()).toBe(original);
  expect(layer(original, "button")).toBe(button);
  expect(serialize([original])).toBe(tree);
  await select(button);
  expect(events).toContainEqual(expect.objectContaining({ type: "to-assistant", action: expect.objectContaining({ source }) }));

  await send({ type: "apply-patch", session: session!, source });
  expect(errors()).toEqual({ type: "diagnostics", errors: [] });

  const query = 'data = Query("load", {}, null)';
  await send({ type: "apply-patch", session: session!, source: `root = data == null ? null : BadWidget()\n${query}` });
  expect(load).not.toHaveBeenCalled();
  expect(state().source).toBe(source);

  const valid = `root = data == null ? null : TextContent(data)\n${query}`;
  await send({ type: "apply-patch", session: session!, source: valid });
  expect(state()).toMatchObject({ session, source: valid, tools: [{ id: "data", kind: "Query", status: "loading" }] });
  expect(canvas()).toBe(original);
  expect(serialize([original])).toContain("Query data · Loading");
  expect(errors()).toEqual({ type: "diagnostics", errors: [] });
  expect(load).toHaveBeenCalledOnce();
  finish("Patched result");
  await vi.waitFor(() => expect(serialize([original])).toContain("Patched result"));
  expect(errors()).toEqual({ type: "diagnostics", errors: [] });
});

test("Stack stretches native children along the cross axis and restores hug sizing when alignment changes", async () => {
  const { send, canvas, state } = await plugin();
  const source = 'root = Stack([copy, "bare"], "column", "m", "stretch")\ncopy = TextContent("Child")';
  await send({ type: "render", theme: "light", source });
  const root = layer(canvas(), "root");
  const copy = layer(root, "copy");
  expect(root.children.map(({ layoutAlign }) => layoutAlign)).toEqual(["STRETCH", "STRETCH"]);
  expect(copy).toMatchObject({ primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "FIXED" });

  const session = state().session!;
  await send({ type: "apply-patch", session, source: 'root = Stack([copy, "bare"], "row", "m", "stretch")' });
  expect(layer(canvas(), "root")).toBe(root);
  expect(layer(root, "copy")).toBe(copy);
  expect(root.children.map(({ layoutAlign }) => layoutAlign)).toEqual(["STRETCH", "STRETCH"]);
  expect(copy).toMatchObject({ primaryAxisSizingMode: "FIXED", counterAxisSizingMode: "AUTO" });

  await send({ type: "apply-patch", session, source: 'root = Stack([copy, "bare"], "row", "m", "center")' });
  expect(root.children.map(({ layoutAlign }) => layoutAlign)).toEqual(["INHERIT", "INHERIT"]);
  expect(copy).toMatchObject({ primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "AUTO" });
});

test("Markdown links and emphasis survive as editable native text ranges", async () => {
  const { send, canvas, state } = await plugin();
  const source = 'root = MarkDownRenderer("See **bold** and *italic*: [docs](https://example.com/guide).")';
  await send({ type: "render", theme: "light", source });
  const line = layer(canvas(), "root").children[0];
  if (line?.type !== "TEXT") throw new Error("Expected Markdown text");
  expect(line.characters).toBe("See bold and italic: docs.");
  expect(line.getRangeFontName(4, 8)).toEqual({ family: "Inter", style: "Bold" });
  expect(line.getRangeFontName(13, 19)).toEqual({ family: "Inter", style: "Italic" });
  expect(line.getRangeHyperlink(21, 25)).toEqual({ type: "URL", value: "https://example.com/guide" });

  await send({ type: "apply-patch", session: state().session!, source: 'root = MarkDownRenderer("See bold and italic: docs.")' });
  expect(layer(canvas(), "root").children[0]).toBe(line);
  expect(line.getRangeFontName(4, 8)).toEqual({ family: "Inter", style: "Regular" });
  expect(line.getRangeHyperlink(21, 25)).toBeNull();

  await send({ type: "apply-patch", session: state().session!, source: 'root = TextContent("An *inline* example")' });
  const inline = layer(canvas(), "root").children[0];
  if (inline?.type !== "TEXT") throw new Error("Expected inline Markdown text");
  expect(inline.characters).toBe("An inline example");
  expect(inline.getRangeFontName(3, 9)).toEqual({ family: "Inter", style: "Italic" });
});

test("natural line and area charts paint curved native paths and keep explicit linear and step paths", async () => {
  const { send, canvas } = await plugin();
  await send({ type: "render", theme: "light", source: `
root = Stack([smooth, area, straight, stepped])
smooth = LineChart(labels, [series], "natural")
area = AreaChart(labels, [series])
straight = LineChart(labels, [series], "linear")
stepped = LineChart(labels, [series], "step")
labels = ["A", "B", "C"]
series = Series("Count", [2, 8, 5])
` });
  const paths = (statement: string) => layer(canvas(), statement).children.flatMap((child) =>
    child.type === "FRAME" ? child.children.flatMap((mark) =>
      mark.type === "VECTOR" ? mark.vectorPaths.map(({ data }) => data) : []) : []);
  expect(paths("smooth")).toEqual(["M 0 117 C 52 58.5 104 0 156 0 C 208 0 260 29.25 312 58.5"]);
  expect(paths("area")).toEqual([
    "M 0 117 C 52 58.5 104 0 156 0 C 208 0 260 29.25 312 58.5 L 312 156 L 0 156 Z",
    paths("smooth")[0],
  ]);
  expect(paths("straight")).toEqual(["M 0 117 L 156 0 L 312 58.5"]);
  expect(paths("stepped")).toEqual(["M 0 117 L 156 117 L 156 0 L 312 0 L 312 58.5"]);
});

test("the plugin applies per-mode canvas, component and chart tokens", async () => {
  const { send, canvas, state } = await plugin((library) => library.setThemeTokens("dark", {
    canvas: "#102030", surface: "#202040", raised: "#304050", chart: ["#ff55aa"],
  }));
  const source = `$name = "Initial"
root = Stack([chart, field])
chart = BarChart(["Jan"], [Series("Builds", [2])])
field = Input("Name", null, null, null, $name)`;
  await send({ type: "render", theme: "light", source });
  const original = canvas();
  const chart = layer(original, "chart");
  expect(serialize([original])).toContain("fill=#eef1f6");
  const { session, fields } = state();
  await send({ type: "edit-field", session: session!, field: fields[0].id, value: "Retained" });
  await send({ type: "set-theme", session: session!, theme: "dark" });
  expect(state()).toMatchObject({ session, theme: "dark", state: { $name: "Retained" } });
  expect(canvas()).toBe(original);
  expect(layer(original, "chart")).toBe(chart);
  const dark = serialize([original]);
  for (const color of ["#102030", "#202040", "#304050", "#ff55aa"]) expect(dark).toContain(`fill=${color}`);
});

test("query-driven entries recover when data arrives during a cancelled edit stream", async () => {
  let finish!: (value: string) => void;
  const load = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
  const { send, canvas, state } = await plugin((library) => library.setToolProvider({ load }));
  const source = 'data = Query("load", {}, null)\nroot = data == null ? null : TextContent(data)';
  await send({ type: "render", theme: "light", source });
  const session = state().session!;
  const original = canvas();
  expect(state().tools).toContainEqual({ id: "data", kind: "Query", status: "loading" });
  expect(serialize([original])).toContain("Query data · Loading");

  await send({ type: "stream-start", id: 51, theme: "light", patchSession: session });
  finish("Current result");
  await send({ type: "get-settings" });
  expect(serialize([original])).not.toContain("Current result");
  await send({ type: "stream-end", id: 51, outcome: "cancelled", source: "root = " });
  expect(canvas()).toBe(original);
  expect(serialize([original])).toContain("Current result");
  expect(state().session).toBe(session);
  expect(state().tools).toEqual([]);
  expect(load).toHaveBeenCalledOnce();
});

test("a title patch retains independent tools, their dependencies and cached reads", async () => {
  const read = vi.fn(async () => "cached");
  const { send, state, canvas } = await plugin((library) => library.setToolProvider({ read }));
  await send({ type: "render", theme: "light", source: `root = TextContent("before")
n = 8
args = {n:n}
q = Query("read", args, "loading")
writeIt = Mutation("write", {arg:other})
other = 42
unused = 3
$a = 4` });
  const session = state().session!;
  await send({ type: "stream-start", id: 60, theme: "light", patchSession: session });
  await send({ type: "stream-end", id: 60, outcome: "complete",
    source: 'root = false ? TextContent("yes") :\n TextContent("after")' });
  expect(serialize([canvas()])).toContain("after");
  for (const id of ["n", "args", "q", "writeIt", "other", "$a"]) expect(state().source).toContain(`\n${id} =`);
  expect(state().source).not.toContain("unused");
  await send({ type: "apply-patch", session, source: "root = TextContent(q)\nwriteIt = null" });
  expect(state().source).not.toContain("other =");
  expect(serialize([canvas()])).toContain("cached");
  expect(read).toHaveBeenCalledOnce();
  await send({ type: "apply-patch", session, source: 'q = null\nroot = TextContent("done")' });
  expect(state().source).toBe('root = TextContent("done")\n$a = 4');
});

test.each(["cancelled", "failed", "complete"] as const)("polling pauses and resumes once after a %s edit", async (outcome) => {
  const read = vi.fn(async () => "cached");
  const { send, state, canvas } = await plugin((library) => library.setToolProvider({ read }));
  vi.useFakeTimers();
  try {
    await send({ type: "render", theme: "light", source: 'q = Query("read", {}, "loading", 1)\nroot = TextContent(q)' });
    await vi.advanceTimersByTimeAsync(0);
    await send({ type: "stream-start", id: 61, theme: "light", patchSession: state().session! });
    await vi.advanceTimersByTimeAsync(1200);
    expect(read).toHaveBeenCalledOnce();
    await send({ type: "stream-end", id: 61, outcome, source: 'root = TextContent("value " + q)' });
    expect(serialize([canvas()])).toContain("cached");
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1100);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test("record fields named value survive commit and Set", async () => {
  const { send, select, canvas } = await plugin();
  const source = `$record = {value:"listed", label:"Ada"}
root = Stack([summary, update])
summary = TextContent($record.value + " " + $record.label)
update = Button("Update", @Set($record, {value:"saved", label:"Grace"}))`;
  await send({ type: "stream-start", id: 62, theme: "light" });
  await send({ type: "stream-preview", id: 62, root: createProgramStream().push(source).root });
  expect(serialize([canvas()])).toContain("listed Ada");
  await send({ type: "stream-end", id: 62, source, outcome: "complete" });
  expect(serialize([canvas()])).toContain("listed Ada");
  await select(layer(canvas(), "update"));
  expect(serialize([canvas()])).toContain("saved Grace");
});

test("a secondary submit validates and sends only live fields of the enclosing form", async () => {
  const write = vi.fn(async () => "ok");
  const { send, state, events, select, canvas } = await plugin((library) => library.setToolProvider({ write }));
  await send({ type: "render", theme: "light", source: `$name = ""
$other = 42
root = Form("f", Buttons([submit, cancel]), [FormControl("Who", who), FormControl("Second", second)])
who = Input("who", null, "text", {required:true}, $name)
second = Input("second")
writeIt = Mutation("write", {name:$name})
submit = Button("Submit", Action([@Run(writeIt), @ToAssistant("save")]), "secondary")
cancel = Button("Cancel", @ToAssistant("cancel"), "secondary")` });
  const replies = () => events.filter((event) => event.type === "to-assistant");
  await select(layer(canvas(), "submit"));
  expect(write).not.toHaveBeenCalled();
  expect(state().fields[0].error).toContain("required");
  await select(layer(canvas(), "cancel"));
  expect(replies()[0].action.text).toBe("cancel");
  for (const [i, value] of ["Grace", "K"].entries()) {
    await send({ type: "edit-field", session: state().session!, field: state().fields[i].id, value });
  }
  await select(layer(canvas(), "submit"));
  await vi.waitFor(() => expect(replies()).toHaveLength(2));
  expect(write).toHaveBeenCalledOnce();
  expect(replies()[1].action.formState).toEqual({ f: {
    who: { componentType: "input", value: "Grace" }, second: { componentType: "input", value: "K" },
  } });
});

test("a late retained text failure restores native edits, order, actions and signatures", async () => {
  const { send, state, canvas, select, figma } = await plugin();
  const source = `root = Stack([link, a, b])
a = TextContent("A")
b = TextContent("B")
link = Button("Open", @OpenUrl("https://example.com/old"))`;
  await send({ type: "render", theme: "light", source });
  const session = state().session!;
  const link = layer(canvas(), "link");
  const a = layer(canvas(), "a").children[0];
  const b = layer(canvas(), "b").children[0];
  if (a.type !== "TEXT" || b.type !== "TEXT") throw new Error("Expected text");
  a.characters = "Designer";
  a.fontSize = 24;
  const before = serialize([canvas()]);
  const setter = vi.spyOn(b, "characters", "set").mockImplementationOnce(() => { throw new Error("late write"); });
  const patch = '$pending = "new"\n' + source.replace("[link, a, b]", "[a, link, b]").replace("old", "new").replace('"A"', '"newA"').replace('"B"', '"newB"');
  await send({ type: "apply-patch", session, source: patch });
  expect(setter).toHaveBeenCalledWith("newB");
  expect(state().state).not.toHaveProperty("$pending");
  expect(serialize([canvas()])).toBe(before);
  await send({ type: "set-theme", session, theme: "light" });
  expect(serialize([canvas()])).toBe(before);
  expect(layer(canvas(), "a").children[0]).toBe(a);
  expect(state().source).toBe(source);
  await select(link);
  expect(figma.openedUrls).toEqual(["https://example.com/old"]);
  expect(state().state).not.toHaveProperty("$pending");
  await send({ type: "apply-patch", session, source: patch });
  expect(a.characters).toBe("newA");
  expect(b.characters).toBe("newB");
});

test("nested Each bindings shadow outer names and expressions omit missing array members", async () => {
  const { send, canvas } = await plugin();
  await send({ type: "render", theme: "light", source: `a = TextContent("A")
root = Stack([TextContent("each=" + @Each([1,2],"x",@Each([8,9],"x",x))),
  TextContent("count=" + @Count([a,b]) + " member=" + a.typeName)])` });
  expect(serialize([canvas()])).toContain("each=8,9,8,9");
  expect(serialize([canvas()])).toContain('"count=1 member="');
});

test("stored retries discard earlier definitions on both sides of an edit", async () => {
  const { send, canvas, state } = await plugin();
  const retry = (old: string, next: string) =>
    `]]>openui:content\n${old}\n]]>openui:content\n${next}\n]]>openui:end`;
  await send({ type: "render", theme: "light",
    source: retry('a = TextContent("obsolete base")', 'root = Stack([t,a,b])\nt = TextContent("ok")') });
  expect(state().source).toBe('root = Stack([t,a,b])\nt = TextContent("ok")');
  const session = state().session!;
  await send({ type: "apply-patch", session, source: retry('b = TextContent("obsolete patch")',
    't = false ? TextContent("wrong") : // else\n TextContent("https://example.org/#changed")') });
  expect(serialize([canvas()])).toContain("https://example.org/#changed");
  expect(state().source).not.toContain("obsolete");
  expect(serialize([canvas()])).not.toContain("obsolete");
});

test("stream-end closes a redefinition after a comment at every split", async () => {
  const { send, canvas, state, events } = await plugin();
  const source = 'root = TextContent("old")\nroot = TextContent("new" # tail';
  for (let id = 1; id < source.length; id++) {
    const parser = createProgramStream();
    await send({ type: "stream-start", id, theme: "light" });
    for (const chunk of [source.slice(0, id), source.slice(id)]) {
      await send({ type: "stream-preview", id, root: parser.push(chunk).root });
    }
    const batch = parser.end();
    await send({ type: "stream-end", id, source, outcome: "complete" });
    expect(serialize([canvas()])).toContain('"new"');
    expect(batch.root?.props.text).toBe("new");
    expect(state().state).toEqual(batch.result.stateDeclarations);
    expect(events.filter(event => event.type === "diagnostics").at(-1)?.errors).toEqual(batch.errors);
  }
});

test("a rootless retry removes only the preview and cancellation restores the session", async () => {
  const { send, figma, state, canvas } = await plugin();
  await send({ type: "render", theme: "light", source: 'root = TextContent("saved")' });
  const saved = canvas();
  const session = state().session;
  await send({ type: "stream-start", id: 77, theme: "light" });
  await send({ type: "stream-preview", id: 77, root: createProgramStream().push('root = TextContent("abandoned")').root });
  expect(figma.currentPage.children).toHaveLength(2);
  await send({ type: "stream-preview", id: 77, root: null });
  expect(figma.currentPage.children).toEqual([saved]);
  await send({ type: "stream-end", id: 77, source: "retrying", outcome: "cancelled" });
  expect(canvas()).toBe(saved);
  expect(state().session).toBe(session);
});

test("required controls submit resolved defaults and re-read bindings after Set", async () => {
  const { send, select, events, state, canvas } = await plugin();
  await send({ type: "render", theme: "light", source: `$q = null
$s = null
$c = {}
root = Form("f", Buttons([go, change]), [FormControl("Quality", choice), FormControl("Size", size), FormControl("Extras", extras)])
choice = RadioGroup("quality", [RadioItem("High","fast","hi"), RadioItem("Low","slow","lo")], "hi", {required:true}, $q)
size = Slider("size", "discrete", 0, 10, 1, [5], "Size", {required:true}, $s)
extras = CheckBoxGroup("extras", [CheckBoxItem("A","option","a",true), CheckBoxItem("B","option","b",false)], {required:true}, $c)
go = Button("Go", @ToAssistant("send"))
change = Button("Change", Action([@Set($q,"lo"), @Set($s,[7]), @Set($c,{b:true}), @ToAssistant("updated")]))` });
  expect(state().fields.map(field => field.value)).toEqual(["hi", "5", true, false]);
  await select(layer(canvas(), "go"));
  await select(layer(canvas(), "change"));
  expect(events.filter(event => event.type === "to-assistant").map(event => event.action.formState)).toMatchObject([
    { f: { quality: { value: "hi" }, size: { value: [5] }, extras: { value: { a: true, b: false } } } },
    { f: { quality: { value: "lo" }, size: { value: [7] }, extras: { value: { a: true, b: true } } } },
  ]);
});

test("computed defaults and provider arguments use the same scoping and omission as text", async () => {
  const read = vi.fn(async () => "done");
  const write = vi.fn(async () => "saved");
  const { send, canvas, state, select } = await plugin(library => library.setToolProvider({ read, write }));
  const count = "@Count([a,z])";
  const nested = '@Each([1,2],"x",@Each([8,9],"x",x))';
  const args = `{n:${count}, m:${nested}}`;
  const source = `a = 1
$n = ${count}
$m = ${nested}
q = Query("read", ${args}, ${args})
w = Mutation("write", ${args})
root = Stack([TextContent("n="+$n+" m="+$m), TextContent("default="+q.n), go])
go = Button("Go", @Run(w))`;
  const expected = { n: 1, m: [[8, 9], [8, 9]] };
  const preview = createProgramStream().push(source);
  expect(preview.root?.props.children).toMatchObject([
    { props: { text: "n=1 m=8,9,8,9" } }, { props: { text: "default=1" } }, { typeName: "Button" },
  ]);
  await send({ type: "render", theme: "light", source });
  expect(state().state).toMatchObject({ $n: expected.n, $m: expected.m });
  expect(read).toHaveBeenCalledWith(expected);
  await select(layer(canvas(), "go"));
  expect(write).toHaveBeenCalledWith(expected);
});

test.each(["complete", "cancelled", "removed"])("dependent reads wait for an edit to finish (%s)", async mode => {
  let finish!: (value: { id: number }) => void;
  const first = () => new Promise<{ id: number }>(resolve => { finish = resolve; });
  const second = vi.fn(async () => "ready");
  const { send, state, canvas } = await plugin(library => library.setToolProvider({ first, second }));
  await send({ type: "render", theme: "light", source: `a = Query("first", {}, {id:0})
b = Query("second", {id:a.id}, "waiting")
root = TextContent("value="+b)` });
  await send({ type: "stream-start", id: 82, theme: "light", patchSession: state().session! });
  finish({ id: 42 });
  await send({ type: "get-settings" });
  await send({ type: "get-settings" });
  expect(second).not.toHaveBeenCalled();
  await send({ type: "stream-end", id: 82, outcome: mode === "cancelled" ? "cancelled" : "complete",
    source: mode === "removed" ? 'root = TextContent("removed")\nb = null' : 'root = TextContent("next="+b)' });
  await send({ type: "get-settings" });
  if (mode === "removed") expect(second).not.toHaveBeenCalled();
  else {
    await vi.waitFor(() => expect(serialize([canvas()])).toContain("ready"));
    expect(second).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledWith({ id: 42 });
  }
});

test("rapid filter changes retain the last successful query until the current one settles", async () => {
  const pending = new Map<string, (result: number) => void>();
  const usage = ({ days }: Record<string, unknown>) => new Promise<number>(resolve => pending.set(String(days), resolve));
  const { send, state, canvas } = await plugin(library => library.setToolProvider({ usage }));
  await send({ type: "render", theme: "light", source: `$days = "7"
q = Query("usage", {days:$days}, 0)
root = Stack([Input("days",null,null,null,$days), TextContent("visits="+q)])` });
  pending.get("7")!(6);
  await vi.waitFor(() => expect(serialize([canvas()])).toContain("visits=6"));
  for (const value of ["30", "90"]) {
    await send({ type: "edit-field", session: state().session!, field: state().fields[0].id, value });
    expect(serialize([canvas()])).toContain("visits=6");
  }
  pending.get("90")!(95);
  await vi.waitFor(() => expect(serialize([canvas()])).toContain("visits=95"));
  pending.get("30")!(31);
  await send({ type: "get-settings" });
  expect(serialize([canvas()])).toContain("visits=95");
});

test("a failed paint cannot add defaults or start new reads in the previous session", async () => {
  const read = vi.fn(async () => "unexpected");
  const { send, state, canvas, figma, events, select } = await plugin(library => library.setToolProvider({ read }));
  const source = 'root = Stack([go])\ngo = Button("Send")';
  await send({ type: "render", theme: "light", source });
  const go = layer(canvas(), "go");
  vi.spyOn(figma, "createText").mockImplementationOnce(() => { throw new Error("allocation failed"); });
  await send({ type: "apply-patch", session: state().session!,
    source: 'root = Stack([go, TextContent($new)])\n$new = "discard"\nq = Query("read", {})' });
  await select(go);
  expect(state().source).toBe(source);
  expect(state().state).toEqual({});
  expect(events.filter(event => event.type === "to-assistant").at(-1)?.action.formState).toEqual({});
  expect(read).not.toHaveBeenCalled();
});

test("a corrected conditional clears the prior runtime diagnostic without repeating it", async () => {
  const { send, events, canvas } = await plugin();
  const render = (source: string) => send({ type: "render", theme: "light", source });
  await render('root = false ? TextContent("no") : null');
  const fixed = 'root = @Count([1,missing]) == 1 ? TextContent("fixed") : null';
  await render(fixed);
  await render(fixed);
  expect(serialize([canvas()])).toContain("fixed");
  expect(events.filter(event => event.type === "diagnostics").map(event => event.errors)).toEqual([
    [expect.objectContaining({ source: "runtime", code: "no-root" })], [],
  ]);
});

test("a refresh queued behind an in-flight read starts once after the edit", async () => {
  let finish!: (value: string) => void;
  const read = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  const { send, select, canvas, state } = await plugin(library => library.setToolProvider({ read }));
  await send({ type: "render", theme: "light", source: `q = Query("read", {}, "waiting")
root = Stack([TextContent(q), refresh])
refresh = Button("Refresh", @Run(q))` });
  await select(layer(canvas(), "refresh"));
  await send({ type: "stream-start", id: 88, theme: "light", patchSession: state().session! });
  finish("first");
  await send({ type: "get-settings" });
  await send({ type: "get-settings" });
  expect(read).toHaveBeenCalledOnce();
  await send({ type: "stream-end", id: 88, source: "", outcome: "cancelled" });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  finish("refreshed");
  await vi.waitFor(() => expect(serialize([canvas()])).toContain("refreshed"));
});

test("prose with an apostrophe before a fenced render or patch keeps a multiline ternary branch", async () => {
  const { send, canvas, state } = await plugin();
  const fenced = (program: string) => `Here's the UI (draft:\n\`\`\`openui\n${program}\n\`\`\``;
  await send({ type: "render", theme: "light",
    source: fenced('root = Stack([t])\nt = false ? TextContent("yes") :\n  TextContent("no")') });
  expect(serialize([canvas()])).toContain('"no"');
  await send({ type: "apply-patch", session: state().session!,
    source: fenced('t = false ? TextContent("old") :\n  TextContent("patched")') });
  expect(serialize([canvas()])).toContain('"patched"');
});
