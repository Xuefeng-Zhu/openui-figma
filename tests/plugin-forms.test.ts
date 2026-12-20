import { afterEach, expect, test, vi } from "vitest";
import { createProgramStream } from "../src/language";
import { recordings } from "../src/ui/recordings";
import type { MockFrame } from "../src/figma-mock";
import { serialize } from "./serialize";
import { layer, plugin } from "./plugin-harness";

// Forms, bindings, tables and actions through the plugin message handlers.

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

test("selecting an accordion header toggles its body and the carousel control advances one slide", async () => {
  const { send, select, state, canvas } = await plugin();
  await send({ type: "render", theme: "light", source: `root = Stack([faq, slides])
faq = Accordion([one, two])
one = AccordionItem("one", "First", [a])
two = AccordionItem("two", "Second", [b])
a = TextContent("Answer A")
b = TextContent("Answer B")
slides = Carousel([[s1], [s2], [s3]])
s1 = TextContent("Slide one")
s2 = TextContent("Slide two")
s3 = TextContent("Slide three")` });
  const header = (item: string) => layer(canvas(), item).children.find(({ name }) => name === "Header") as MockFrame;
  const shown = (id: string) => layer(canvas(), id).visible;
  const control = () => layer(canvas(), "slides").children.find(({ name }) => name === "Next slide") as MockFrame;
  const slides = () => layer(canvas(), "slides").children.filter(({ name }) => name.startsWith("Slide")).map(({ visible }) => visible);
  const [answerA, slideOne] = [layer(canvas(), "a"), layer(canvas(), "s1")];
  expect([shown("a"), shown("b")]).toEqual([true, true]);
  expect(slides()).toEqual([true, false, false]);

  await select(header("one"));
  expect([shown("a"), shown("b")]).toEqual([false, true]);
  await select(layer(canvas(), "b"));
  expect([shown("a"), shown("b")]).toEqual([false, true]);
  await select(header("one"));
  expect([shown("a"), shown("b")]).toEqual([true, true]);
  expect(layer(canvas(), "a")).toBe(answerA);

  await select(control());
  expect(slides()).toEqual([false, true, false]);
  await select();
  await select(control());
  await select();
  await select(control());
  expect(slides()).toEqual([true, false, false]);
  expect(layer(canvas(), "s1")).toBe(slideOne);
  expect(state().fields).toEqual([]);
});
