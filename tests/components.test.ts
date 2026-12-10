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
