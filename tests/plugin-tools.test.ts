import { afterEach, expect, test, vi } from "vitest";
import { createProgramStream } from "../src/language";
import { promptForLibrary } from "../src/prompt";
import { serialize } from "./serialize";
import { layer, plugin } from "./plugin-harness";

// Queries, mutations and expression evaluation through the plugin message handlers.

afterEach(() => vi.unstubAllGlobals());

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

test("nested Each bindings shadow outer names and expressions omit missing array members", async () => {
  const { send, canvas } = await plugin();
  await send({ type: "render", theme: "light", source: `a = TextContent("A")
root = Stack([TextContent("each=" + @Each([1,2],"x",@Each([8,9],"x",x))),
  TextContent("count=" + @Count([a,b]) + " member=" + a.typeName)])` });
  expect(serialize([canvas()])).toContain("each=8,9,8,9");
  expect(serialize([canvas()])).toContain('"count=1 member="');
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
