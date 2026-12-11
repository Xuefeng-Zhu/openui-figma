import { afterEach, expect, test, vi } from "vitest";
import type { FigmaLibrary } from "../src/figma-library";
import { createProgramStream } from "../src/language";
import { FigmaMock, type MockFrame } from "../src/figma-mock";
import { promptForLibrary } from "../src/prompt";
import type { PanelMessage, PluginMessage } from "../src/protocol";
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

async function plugin(configure?: (library: FigmaLibrary) => void) {
  vi.resetModules();
  const figma = new FigmaMock();
  const events: PluginMessage[] = [];
  const ui: { onmessage?: (message: PanelMessage) => Promise<void>; postMessage: (message: PluginMessage) => void } = {
    postMessage: (message) => events.push(message),
  };
  vi.stubGlobal("figma", Object.assign(figma, { ui, showUI() {} }));
  vi.stubGlobal("__html__", "");
  if (configure) configure((await import("../src/plugin-config")).pluginLibrary);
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
  expect(state().fields.find(({ id }) => id === field.id)?.error).toContain("required");
  expect(state().state.$saved).toBe(false);
  await send({ type: "edit-field", session, field: field.id, value: "New Workspace" });
  await select();
  await select(save);
  await vi.waitFor(() => expect(state().state.$saved).toBe(true));
  expect(confirmation.visible).toBe(true);
  await select(reset);
  expect(state().state).toMatchObject({
    $workspace: "Design Studio", $cadence: "weekly", $subscriptions: { summary: true, releases: false }, $saved: false,
  });
  expect(canvas()).toBe(original);
  expect(layer(canvas(), "monthly")).toBe(monthly);
  expect(figma.stats.created - figma.stats.removed).toBe(initialNodes);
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
  const { send, events, canvas, state } = await plugin((library) => library.registerComponent("Fragile", {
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
  await send({ type: "stream-preview", id: 18, root: createProgramStream(spec).push(failed).root });
  expect(events.at(-1)).toEqual({ type: "diagnostics", errors: [expected] });
  expect(serialize([sibling])).toContain("During failure");
  expect(layer(canvas(), "fragile")).toBe(fragile);
  expect(fragile.children[0]).toBe(caption);
  await send({ type: "stream-end", id: 18, source: failed, outcome: "complete" });
  expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [expected] });
  expect(layer(canvas(), "sibling")).toBe(sibling);
  expect(serialize([fragile])).toContain("Last good");

  await send({ type: "apply-patch", session: state().session!, source: 'fragile = Fragile("Recovered")' });
  expect(events.filter(({ type }) => type === "diagnostics").at(-1)).toEqual({ type: "diagnostics", errors: [] });
  expect(layer(canvas(), "fragile")).toBe(fragile);
  expect(fragile.children[0]).toBe(caption);
  expect(serialize([fragile])).toContain("Recovered");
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
  expect(layer(canvas(), "valid")).toBe(retained);
  await send({ type: "render", theme: "light", source: 'root = Stack([valid])\nvalid = TextContent("Retained")' });
  expect(latest()).toEqual([]);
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
    await send({ type: "stream-end", id, source: partial, outcome });
    expect(events).toContainEqual({ type: "stream-finished", id });
    expect(load).not.toHaveBeenCalled();
  }

  await stopStream(1);
  expect(state().session).toBeNull();
  await select(layer(canvas(), "retry"));
  expect(load).not.toHaveBeenCalled();
  expect(serialize(figma.currentPage.children)).toContain("Read 0");

  const committed = 'root = TextContent("Committed")';
  await send({ type: "render", theme: "dark", source: committed });
  const session = state().session;
  expect(session).not.toBeNull();
  await stopStream(2);
  expect(state()).toMatchObject({ session, source: committed, theme: "dark" });
  expect(serialize(figma.currentPage.children)).toContain("Committed");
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

  read.calls[0].fail(new Error("Report unavailable"));
  await vi.waitFor(() => expect(state().tools).toContainEqual({
    id: "report", kind: "Query", status: "error", error: expect.stringContaining("Report unavailable"),
  }));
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
