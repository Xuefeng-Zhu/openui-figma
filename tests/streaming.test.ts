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

test("forward refs are reserved in order, survive a partial definition, and reuse their frame twice", async () => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const stream = createProgramStream();
  const parts = [
    "Here is the layout\n```openui\nroot = Stack([fixed, later, fixed, later])\nfixed = TextContent(\"Present\")\n",
    "later = Card(",
    "[TextContent(\"Here\")])\n```",
  ];

  async function push(chunk: string) {
    return renderer.render(stream.push(chunk).root, { streaming: true });
  }

  await push(parts[0]);
  const pending = frames(figma.currentPage.children, "later");
  const fixed = frames(figma.currentPage.children, "fixed");
  expect(pending.map((node) => node.name)).toEqual(["Pending · later", "Pending · later"]);
  expect(fixed).toHaveLength(2);
  const root = frames(figma.currentPage.children, "root")[0];
  expect(root.children).toEqual([fixed[0], pending[0], fixed[1], pending[1]]);

  await push(parts[1]);
  expect(frames(figma.currentPage.children, "later")).toEqual(pending);
  expect(root.children).toEqual([fixed[0], pending[0], fixed[1], pending[1]]);
  await push(parts[2]);
  const created = figma.stats.created;
  await renderer.render(stream.end().root);
  expect(root.children).toEqual([fixed[0], pending[0], fixed[1], pending[1]]);
  expect(pending.map((node) => node.name)).toEqual(["Card · later", "Card · later"]);
  expect(figma.stats).toMatchObject({ created, removed: 2 });

  const batch = new FigmaMock();
  await new FigmaRenderer(batch).render(evaluateProgram(parts.join("")).root);
  expect(serialize(figma.currentPage.children)).toBe(serialize(batch.currentPage.children));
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
