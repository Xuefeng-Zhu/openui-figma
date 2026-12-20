import { expect, test } from "vitest";
import { FigmaMock } from "../src/figma-mock";
import { createProgramStream, evaluateProgram } from "../src/language";
import { FigmaRenderer } from "../src/renderer";
import { promptOptions } from "../src/default-library/spec.json";
import { serialize } from "./serialize";

type MockScene = ReturnType<FigmaMock["createFrame"]>["children"][number];
type MockFrame = Extract<MockScene, { type: "FRAME" }>;

function frames(nodes: readonly MockScene[], id: string): MockFrame[] {
  return nodes.flatMap((node) => node.type === "FRAME"
    ? [...(node.getPluginData("statementId") === id ? [node] : []), ...frames(node.children, id)]
    : []);
}

test("unresolved references are omitted and late arrivals retain referenced and inline siblings", async () => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const stream = createProgramStream();
  const parts = [
    "Here is the layout\n```openui\nroot = Stack([fixed, later, fixed, later, TextContent(\"Inline\")])\nfixed = TextContent(\"Present\")\n",
    "later = Card(",
    "[TextContent(\"Here\")])\n```",
  ];

  async function push(chunk: string) {
    return renderer.render(stream.push(chunk).root, { streaming: true });
  }

  await push(parts[0]);
  const fixed = frames(figma.currentPage.children, "fixed");
  expect(frames(figma.currentPage.children, "later")).toEqual([]);
  expect(fixed).toHaveLength(2);
  const root = frames(figma.currentPage.children, "root")[0];
  const inline = root.children[2];
  expect(root.children).toEqual([fixed[0], fixed[1], inline]);

  await push(parts[1]);
  expect(root.children).toEqual([fixed[0], fixed[1], inline]);
  await push(parts[2]);
  const later = root.children.filter((node) => node.getPluginData("statementId") === "later");
  expect(later.map((node) => node.name)).toEqual(["Card · later", "Card · later"]);
  expect(root.children).toEqual([fixed[0], later[0], fixed[1], later[1], inline]);
  const created = figma.stats.created;
  const final = stream.end();
  expect(final).toEqual(evaluateProgram(parts.join("")));
  await renderer.render(final.root);
  expect(root.children).toEqual([fixed[0], later[0], fixed[1], later[1], inline]);
  expect(figma.stats).toMatchObject({ created, removed: 0 });

  const batch = new FigmaMock();
  await new FigmaRenderer(batch).render(evaluateProgram(parts.join("")).root);
  expect(serialize(figma.currentPage.children)).toBe(serialize(batch.currentPage.children));
});

test("mixed and nested slot arrays retain scalar text layers when a reference arrives", async () => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const mixed = 'root = Stack(["Hi", 42, false, null, TextContent("Kept")])';
  const batch = await renderer.render(evaluateProgram(mixed).root);
  expect(batch?.children[0]).toMatchObject({ children: [
    { type: "TEXT", characters: "Hi" },
    { type: "TEXT", characters: "42" },
    { type: "TEXT", characters: "false" },
    { type: "FRAME", children: [{ type: "TEXT", characters: "Kept" }] },
  ] });

  const stream = createProgramStream();
  await renderer.render(stream.push('root = Stack([later, ["Hi", [42, false, null]], TextContent("Kept")])\n').root, { streaming: true });
  const root = frames(figma.currentPage.children, "root")[0];
  const siblings = [...root.children];
  expect(siblings.map(({ type }) => type)).toEqual(["TEXT", "TEXT", "TEXT", "FRAME"]);
  await renderer.render(stream.push('later = TextContent("Arrived")\n').root, { streaming: true });
  expect(root.children[0]).toBe(frames(figma.currentPage.children, "later")[0]);
  siblings.forEach((sibling, index) => expect(root.children[index + 1]).toBe(sibling));
  await renderer.render(stream.end().root);
  expect(root.children.slice(1).map(({ id }) => id)).toEqual(siblings.map(({ id }) => id));
});

test.each(promptOptions.examples.map((example) => {
  const boundary = example.indexOf("\n\n");
  return [example.slice(0, boundary), example.slice(boundary + 2)] as const;
}))("chunked prompt example agrees with batch: %s", async (_name, source) => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const stream = createProgramStream();
  let baseline: MockFrame | undefined;
  for (let at = 0; at < source.length; at += 59) {
    const { root } = stream.push(source.slice(at, at + 59));
    await renderer.render(root, { streaming: true });
    const anchor = frames(figma.currentPage.children, "root")[0];
    if (!anchor) continue;
    if (baseline) expect(anchor).toBe(baseline);
    baseline = anchor;
  }

  const final = stream.end();
  expect(final.root).not.toBeNull();
  expect(final.errors).toEqual([]);
  await renderer.render(final.root);
  const batch = new FigmaMock();
  await new FigmaRenderer(batch).render(evaluateProgram(source).root);
  expect(serialize(figma.currentPage.children)).toBe(serialize(batch.currentPage.children));
  const { created, removed } = figma.stats;
  expect(created - removed).toBe(batch.stats.created);
  const withoutRetentionBaseline = batch.stats.created * 2;
  expect(created).toBeLessThan(withoutRetentionBaseline);
  await renderer.render(final.root);
  expect(figma.stats).toMatchObject({ created, removed });
});

test.each([
  { block: 'TagBlock(["A",null,"B"])', field: "tags", values: ["A", null, "B"] },
  {
    block: 'ImageGallery([{src:"https://example.org/a.jpg",alt:"A"},null,{src:"https://example.org/b.jpg",alt:"B"}])',
    field: "images",
    values: [{ alt: "A" }, null, { alt: "B" }],
  },
  { block: 'Slider("score","discrete",0,10,1,[1,null,3],"Scores")', field: "defaultValue", values: [1, null, 3] },
])("nullable $field preserve the list and following content", async ({ block, field, values }) => {
  const stream = createProgramStream();
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const source = `root = Stack([block,TextContent("OK")])\nblock = ${block}\n`;
  for (const streaming of [true, false]) {
    const { root, errors } = streaming ? stream.push(source) : stream.end();
    expect(errors).toEqual([]);
    expect(root?.props.children).toMatchObject([
      { props: { [field]: values } },
      { typeName: "TextContent", props: { text: "OK" } },
    ]);
    const diagnostics: unknown[] = [];
    await renderer.render(root, { streaming, onError: (error) => diagnostics.push(error) });
    expect(diagnostics).toEqual([]);
    const widget = frames(figma.currentPage.children, "block")[0];
    if (field === "tags") {
      expect(widget.children).toMatchObject(["A", "B"].map((characters) => ({
        children: [{ type: "TEXT", characters }],
      })));
    } else if (field === "images") {
      expect(widget.children).toMatchObject(["A", "B"].map((characters) => ({
        children: [{ type: "RECTANGLE", name: `Image · ${characters}` }, { type: "TEXT", characters }],
      })));
    } else {
      expect(widget.children.find(({ name }) => name === "Track")).toMatchObject({
        children: [{ name: "Rail" }, { name: "Value" }, { name: "Thumb 1" }, { name: "Thumb 2" }],
      });
    }
    expect(frames(figma.currentPage.children, "root")[0].children[1]).toMatchObject({
      children: [{ type: "TEXT", characters: "OK" }],
    });
  }
});

test.each([
  ['root = TextContent("old")\nroot = TextContent("new', "old", "new"],
  ['$label = "one"\nroot = TextContent($label)\n$label = "two', "one", "two"],
  ['root = false ? TextContent("yes") :\n  TextContent("no")', "no", "no"],
])("preview and final values at every split of %s", (source, preview, final) => {
  const batch = evaluateProgram(source);
  expect(batch.root?.props.text).toBe(final);
  for (let i = 1; i < source.length; i++) {
    const stream = createProgramStream();
    stream.push(source.slice(0, i));
    expect(stream.push(source.slice(i)).root?.props.text).toBe(preview);
    expect(stream.end()).toEqual(batch);
  }
});

test("resolving a scalar before a literal retains the literal's native text layer", async () => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const stream = createProgramStream();
  await renderer.render(stream.push('root = Stack([early, "Late"])\n').root);
  const root = frames(figma.currentPage.children, "root")[0];
  const late = root.children[0];
  await renderer.render(stream.push('early = "Early"').root);
  expect(root.children[1]).toBe(late);
});

test("computed arrays omit unresolved refs and component members stay private", () => {
  const stream = createProgramStream();
  const source = 'root = TextContent("count=" + @Count([a,b]) + " member=" + a.typeName)\na = TextContent("A")\n';
  expect(stream.push(source).root?.props.text).toBe("count=1 member=");
  expect(stream.push('b = TextContent("B")').root?.props.text).toBe("count=2 member=");
  expect(stream.end().root?.props.text).toBe("count=2 member=");
});

test.each(["#", "//"])("a %s comment after a ternary colon preserves the next branch", marker => {
  const source = `root = false ? TextContent("yes") : ${marker} else
  TextContent("https://example.org/#no")`;
  const stream = createProgramStream();
  stream.push(source.slice(0, source.indexOf("\n")));
  expect(stream.push(source.slice(source.indexOf("\n"))).root?.props.text).toBe("https://example.org/#no");
  expect(stream.end()).toEqual(evaluateProgram(source));
});

test("component members remain opaque after indexing, plucking and conditional selection", () => {
  const { root } = evaluateProgram(`a = TextContent("private")
root = TextContent("[" + [a][0].typeName + "/" + [a,null].typeName + "/" + (true ? a : null).props + "]")`);
  expect(root?.props.text).toBe("[/,/]");
});

test.each([
  ["an apostrophe", "Here's the UI:"],
  ["an unbalanced parenthesis", "Here is the UI (with notes:"],
  ["a question and a colon", "Want it? Here: the UI"],
])("prose with %s before a fence keeps a multiline ternary branch", (_, prose) => {
  const source = `${prose}\n\`\`\`openui\nroot = false ? TextContent("yes") :\n  TextContent("no")\n\`\`\`\nThat's all.`;
  const batch = evaluateProgram(source);
  expect(batch.root?.props.text).toBe("no");
  expect(batch.errors).toEqual([]);
  for (let at = 1; at < source.length; at++) {
    const stream = createProgramStream();
    stream.push(source.slice(0, at));
    stream.push(source.slice(at));
    expect(stream.end()).toEqual(batch);
  }
});

test("component members stay opaque through objects, member chains, selections and loop binders", () => {
  const source = `a = TextContent("A")
o = {c: a, n: 1}
items = [{type: "element", label: "plain"}]
root = TextContent("[" + o.c.typeName + "/" + @First([a]).typeName + "/" + @Last([a]).props + "/" +
  @Each([a], "x", x.typeName) + "/" + @Each([a], "x", x.props.text) + "/" + o.n + "/" +
  @Each(items, "x", x.label) + "/" + @Each([1, 2], "x", x + 1) + "]")`;
  const expected = "[/////1/plain/2,3]";
  expect(evaluateProgram(source).root?.props.text).toBe(expected);
  const stream = createProgramStream();
  stream.push(source);
  expect(stream.end().root?.props.text).toBe(expected);
});

test("components selected from arrays and loops still render", () => {
  const { root } = evaluateProgram(`a = TextContent("A")
root = Stack([@First([a]), @Each([a], "x", x), {c: a}.c, [a][0]])`);
  expect((root?.props.children as { typeName: string }[][]).flat().map(child => child.typeName)).toEqual(["TextContent", "TextContent", "TextContent", "TextContent"]);
});
