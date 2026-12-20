import { crc32 } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import { createProgramStream } from "../src/language";
import { promptForLibrary } from "../src/prompt";
import { loadImage } from "../src/ui/images";
import { streamProgram } from "../src/ui/stream";
import type { MockFrame } from "../src/figma-mock";
import type { PanelMessage } from "../src/protocol";
import { serialize } from "./serialize";
import { layer, plugin } from "./plugin-harness";

// Canvas commands, images, registration and native layout through the plugin message handlers.

afterEach(() => vi.unstubAllGlobals());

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
