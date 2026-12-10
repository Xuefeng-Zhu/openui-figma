import { expect, test } from "vitest";
import { FigmaMock } from "../src/figma-mock";

test("text edits require asynchronously loaded fonts", async () => {
  const figma = new FigmaMock();
  const text = figma.createText();
  const load = figma.loadFontAsync(text.fontName);
  expect(() => { text.characters = "Hello"; }).toThrow(/unloaded font/);
  expect(() => { text.fontSize = 16; }).toThrow(/unloaded font/);
  await load;
  text.characters = "Hello";
  text.fontSize = 16;
  const bold = { family: "Inter", style: "Bold" };
  expect(() => { text.fontName = bold; }).toThrow(/Inter Bold/);
  await figma.loadFontAsync(bold);
  text.fontName = bold;
  expect(text.characters).toBe("Hello");
});

test("nodes reparent, reorder, store metadata, zoom and remove with their children", async () => {
  const figma = new FigmaMock();
  const original = figma.currentPage;
  const page = figma.createPage();
  await figma.setCurrentPageAsync(page);
  const frame = figma.createFrame();
  const vector = figma.createVector();
  const line = figma.createLine();
  frame.appendChild(line);
  frame.insertChild(0, vector);
  expect(page.children).toEqual([frame]);
  expect(original.children).toEqual([]);
  expect(frame.children).toEqual([vector, line]);
  frame.appendChild(vector);
  expect(frame.children).toEqual([line, vector]);
  vector.setPluginData("statementId", "series");
  expect(vector.getPluginData("statementId")).toBe("series");
  figma.viewport.scrollAndZoomIntoView([vector]);
  expect(figma.viewport.lastZoom).toEqual([vector]);
  frame.remove();
  expect(vector.removed).toBe(true);
  expect(page.children).toEqual([]);
  expect(figma.stats).toMatchObject({ created: 3, removed: 3 });
  page.remove();
  expect(figma.currentPage).toBe(original);
});
