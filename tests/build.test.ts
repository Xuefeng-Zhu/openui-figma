import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, test } from "vitest";

test("the published language core parses and evaluates in a bare ES2017 plugin sandbox", async () => {
  const { outputFiles, metafile } = await build({
    stdin: {
      contents: `
        import { createParser, evaluateRoot } from "@openuidev/lang-core";
        const schema = {
          $defs: { Text: { type: "object", properties: { text: { type: "string" } } } },
          properties: { Text: { $ref: "#/$defs/Text" } }
        };
        const result = createParser(schema, "Text").parse('root = Text("Hello")');
        globalThis.result = evaluateRoot(result, { ctx: { getState: () => null, resolveRef: () => null }, library: { components: {} }, store: null });
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2017",
    write: false,
    metafile: true,
  });
  const sandbox: { result?: unknown } = {};
  runInNewContext(outputFiles[0].text, sandbox);
  expect(sandbox.result).toMatchObject({ type: "element", typeName: "Text", props: { text: "Hello" } });
  expect(Object.values(metafile.outputs).flatMap((output) => output.imports)).toEqual([]);
});
