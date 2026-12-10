import { expect, test } from "vitest";
import { FigmaMock } from "../src/figma-mock";
import { InteractiveProgram } from "../src/interactive-program";
import { FigmaRenderer } from "../src/renderer";

test("all fourteen built-ins resolve into editable Figma text, including Each with loop locals", async () => {
  const source = `$values = [3, 1, 2]
root = Stack([
  TextContent("Count " + @Count($values)),
  TextContent("First " + @First($values)),
  TextContent("Last " + @Last($values)),
  TextContent("Sum " + @Sum($values)),
  TextContent("Avg " + @Avg($values)),
  TextContent("Min " + @Min($values)),
  TextContent("Max " + @Max($values)),
  TextContent("Filter " + @Filter([{n: 1}, {n: 3}], "n", ">", 1)[0].n),
  TextContent("Sort " + @Sort($values, "")[0]),
  TextContent("Round " + @Round(1.235, 2)),
  TextContent("Abs " + @Abs([-3, [4, -5]])[1][1]),
  TextContent("Floor " + @Floor(-1.2)),
  TextContent("Ceil " + @Ceil(-1.2)),
  Stack(@Each($values, "n", TextContent("Each " + n)))
])`;
  const figma = new FigmaMock();
  const program = new InteractiveProgram(1, source, () => {});
  program.mount(() => {});
  try {
    const view = program.render();
    expect(view.errors).toEqual([]);
    await new FigmaRenderer(figma).render(view.root);
    type Node = typeof figma.currentPage.children[number];
    function labels(nodes: readonly Node[]): string[] {
      return nodes.flatMap((node) => node.type === "TEXT" ? [node.characters]
        : node.type === "FRAME" ? labels(node.children) : []);
    }
    expect(labels(figma.currentPage.children)).toEqual([
      "Count 3", "First 3", "Last 2", "Sum 6", "Avg 2", "Min 1", "Max 3",
      "Filter 3", "Sort 1", "Round 1.24", "Abs 5", "Floor -2", "Ceil -1",
      "Each 3", "Each 1", "Each 2",
    ]);
  } finally {
    program.dispose();
  }
});
