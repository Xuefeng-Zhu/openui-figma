import { expect, test } from "vitest";
import { FigmaMock } from "../src/figma-mock";
import { evaluateProgram } from "../src/language";
import { FigmaRenderer } from "../src/renderer";
import { components } from "../src/default-library/spec.json";
import samples from "./component-samples.json";
import { serialize } from "./serialize";

test("the component samples cover the complete default catalog", () => {
  expect(Object.keys(samples).sort()).toEqual(Object.keys(components).sort());
  expect(Object.keys(components)).toHaveLength(84);
});

test.each(Object.entries(samples))("%s", async (signature, invocation) => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const { root, result, errors } = evaluateProgram(`root = ${invocation}`);
  expect(result.meta.errors).toEqual([]);
  expect(errors).toEqual([]);
  expect(root?.typeName).toBe(signature);
  await renderer.render(root);
  const native = serialize(figma.currentPage.children);
  expect(native).toContain(`${signature} · root`);
  expect(native.split("\n").length).toBeGreaterThan(2);
  expect(native).toMatchSnapshot();
});

test("dark mode restyles retained native layers, and bound field defaults are rendered", async () => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const { root } = evaluateProgram(`
    root = Stack([avatar, field])
    avatar = Image("Trail", "https://example.org/photo.jpg")
    $value = "Saved name"
    field = Input("name", "Choose a name", "text", null, $value)
  `);
  const canvas = await renderer.render(root);
  const light = serialize(figma.currentPage.children);
  const created = figma.stats.created;
  expect(await renderer.render(root, { theme: "dark" })).toBe(canvas);
  expect(figma.stats).toMatchObject({ created, removed: 0 });
  const dark = serialize(figma.currentPage.children);
  expect(dark).toContain("Saved name");
  expect(dark).toContain('imageSource="https://example.org/photo.jpg"');
  expect(dark).toContain("fill=#303e53,IMAGE");
  expect(dark).not.toBe(light);
  expect(dark).toMatchSnapshot();
});

test("editable chart marks and slider tracks stay finite across large numeric ranges", async () => {
  const figma = new FigmaMock();
  const { root } = evaluateProgram(`
    root = Stack([
      BarChart(["A", "B"], [Series("First", [1e308, -1e308]), Series("Second", [1e308, -1e308])], "stacked"),
      LineChart(["A", "B"], [Series("Extreme", [-1e308, 1e308])]),
      ScatterChart([ScatterSeries("Points", [Point(-1e308, 1e308), Point(1e308, -1e308)])]),
      RadialChart(["A", "B"], [1e308, 5e307]),
      Slider("number", "continuous", -1e308, 1e308, null, [1e308])
    ])
  `);
  expect(root).not.toBeNull();
  await new FigmaRenderer(figma).render(root);
  const native = serialize(figma.currentPage.children);
  expect(native).toContain('VECTOR "Series 1 segment 1"');
  expect(native).toContain('ELLIPSE "Point 1.2"');
  expect(native).toContain('ELLIPSE "Ring 1"');
  expect(native).toContain('ELLIPSE "Thumb 1"');
  expect(native).toContain('RECTANGLE "Bar 2.2"');
  expect(native).not.toMatch(/NaN|Infinity/);
});

test("native layers describe their content and keep text readable with low-contrast overrides", async () => {
  const figma = new FigmaMock();
  const renderer = new FigmaRenderer(figma);
  const { root } = evaluateProgram(`
    root = Stack([action, hero, chart])
    action = Button("Book a tour")
    hero = Image("Pine trees on a mountain path")
    chart = BarChart(["May"], [Series("Tours", [12])])
  `);
  await renderer.render(root, {
    tokens: { canvas: "#222222", surface: "#222222", text: "#222222", secondary: "#222222", onAccent: "#222222", accent: "#222222" },
  });
  type Node = typeof figma.currentPage.children[number];
  function descendants(nodes: readonly Node[]): Node[] {
    return nodes.flatMap((node) => [node, ...(node.type === "FRAME" ? descendants(node.children) : [])]);
  }
  const nodes = descendants(figma.currentPage.children);
  const action = nodes.find((node) => node.name === "Button · action · Book a tour");
  expect(action?.getPluginData("openuiDescription")).toBe("Book a tour");
  const image = nodes.find((node) => node.type === "RECTANGLE" && node.name === "Image · Pine trees on a mountain path");
  expect(image?.getPluginData("openuiDescription")).toBe("Pine trees on a mountain path");
  expect(image?.getPluginData("imageAlt")).toBe("Pine trees on a mountain path");
  const labels = nodes.filter((node) => node.type === "TEXT");
  expect(labels.map((node) => node.characters)).toContain("May");
  for (const node of labels) {
    expect(node.fontSize).toBeGreaterThanOrEqual(12);
    expect(node.fills).toEqual([{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }]);
  }
});
