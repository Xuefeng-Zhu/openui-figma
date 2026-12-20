import { afterEach, expect, test, vi } from "vitest";
import { createProgramStream } from "../src/language";
import { serialize } from "./serialize";
import { layer, plugin } from "./plugin-harness";

// Live patches and rejected replacements through the plugin message handlers.

afterEach(() => vi.unstubAllGlobals());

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
