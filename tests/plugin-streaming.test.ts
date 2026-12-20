import { afterEach, expect, test, vi } from "vitest";
import { createProgramStream } from "../src/language";
import { streamProgram } from "../src/ui/stream";
import { serialize } from "./serialize";
import { layer, plugin } from "./plugin-harness";

// Streaming previews, termination and diagnostics through the plugin message handlers.

afterEach(() => vi.unstubAllGlobals());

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
