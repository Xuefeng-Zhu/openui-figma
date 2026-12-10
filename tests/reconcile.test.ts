import type { ElementNode } from "@openuidev/lang-core";
import { expect, test } from "vitest";
import { FigmaMock } from "../src/figma-mock";
import { FigmaRenderer } from "../src/renderer";
import { pendingComponent } from "../src/renderer/view";

const element = (typeName: string, statementId: string, props: ElementNode["props"] = {}): ElementNode =>
  ({ type: "element", typeName, statementId, props, partial: false });
const text = (id: string, value: string) => element("TextContent", id, { text: value });
const stack = (...children: ElementNode[]) => element("Stack", "root", { children });

test("matching layers survive reorder, repeated statements, text updates and placeholder resolution", async () => {
  const figma = new FigmaMock();
  const unrelated = figma.createRectangle();
  const renderer = new FigmaRenderer(figma);
  await renderer.render(stack(text("first", "one"), element(pendingComponent, "later"), text("first", "two")));
  const canvas = figma.currentPage.children[1];
  if (canvas.type !== "FRAME" || canvas.children[0].type !== "FRAME") throw new Error("Missing root frame");
  const root = canvas.children[0];
  const [first, later, second] = root.children;
  const created = figma.stats.created;

  await renderer.render(stack(text("later", "now ready"), text("first", "changed"), text("first", "two")));
  expect(figma.currentPage.children).toEqual([unrelated, canvas]);
  expect(root.children).toEqual([later, first, second]);
  expect(later.name).toBe("TextContent · later");
  expect(later.getPluginData("statementId")).toBe("later");
  expect(figma.stats.created).toBe(created + 1);
  expect(figma.stats.removed).toBe(1);
  expect(figma.stats.fontLoads).toEqual([
    { family: "Inter", style: "Regular" }, { family: "Inter", style: "Bold" },
  ]);

  await renderer.render(stack(text("later", "now ready"), text("first", "changed")));
  expect(root.children).toEqual([later, first]);
  expect(second.removed).toBe(true);
});
