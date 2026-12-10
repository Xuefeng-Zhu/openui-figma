import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, test, vi } from "vitest";
import manifest from "../manifest.json";
import { FigmaMock } from "../src/figma-mock";
import { serialize } from "./serialize";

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

test("the manifest's built plugin renders a pasted program with only the Figma globals", async () => {
  const output = mkdtempSync(join(tmpdir(), "openui-figma-"));
  try {
    execFileSync(process.execPath, ["scripts/build.mjs", output]);
    expect(manifest.editorType).toEqual(["figma"]);
    expect(manifest.main).toBe("dist/code.js");
    expect(manifest.ui).toBe("dist/ui.html");
    const code = readFileSync(join(output, basename(manifest.main)), "utf8");
    const html = readFileSync(join(output, basename(manifest.ui)), "utf8");
    const source = /<textarea[^>]*>([\s\S]+?)<\/textarea>/.exec(html)?.[1];
    const script = /<script>([\s\S]+?)<\/script>/.exec(html)?.[1];
    if (!source || !script) throw new Error("The built iframe must contain a sample and a submit handler");

    const figma = new FigmaMock();
    const posted: unknown[] = [];
    const ui: { onmessage?: (message: unknown) => Promise<void>; postMessage: (message: unknown) => void } = {
      postMessage: (message) => posted.push(message),
    };
    const showUI = vi.fn();
    runInNewContext(code, { figma: Object.assign(figma, { showUI, ui }), __html__: html });
    expect(showUI).toHaveBeenCalledWith(html, expect.objectContaining({ themeColors: true }));
    if (!ui.onmessage) throw new Error("The plugin didn't register a message handler");

    const fields = {
      render: { addEventListener: (_event: string, handler: (event: { preventDefault(): void }) => void) => { submit = handler; } },
      program: { value: source },
      theme: { value: "light" },
      submit: { disabled: false },
      status: { textContent: "", dataset: { error: "" } },
    };
    let submit: ((event: { preventDefault(): void }) => void) | undefined;
    let receive: ((event: { source: unknown; data: unknown }) => void) | undefined;
    let request: unknown;
    const parent = { postMessage: (message: { pluginMessage: unknown }) => { request = message.pluginMessage; } };
    const window = { addEventListener: (_event: string, handler: typeof receive) => { receive = handler; } };
    runInNewContext(script, {
      document: { getElementById: (id: keyof typeof fields) => fields[id] },
      parent,
      window,
    });
    if (!submit || !receive) throw new Error("The iframe didn't register both event handlers");

    submit({ preventDefault() {} });
    expect(fields.submit.disabled).toBe(true);
    await ui.onmessage(request);
    expect(posted.at(-1)).toMatchObject({ type: "status", error: false });
    const [canvas] = figma.currentPage.children;
    expect(serialize([canvas])).toContain("Project overview");
    expect(figma.viewport.lastZoom).toEqual([canvas]);

    receive({ source: parent, data: { pluginMessage: posted.at(-1) } });
    expect(fields.submit.disabled).toBe(false);
    expect(fields.status.textContent).toBe("Rendered on the current page.");

    await ui.onmessage({ type: "render", source: 'root = TextContent("Edited")', theme: "dark" });
    expect(figma.currentPage.children).toEqual([canvas]);
    expect(serialize([canvas])).toContain("Edited");
    const current = serialize([canvas]);
    await ui.onmessage({ type: "render", source: "invalid", theme: "dark" });
    expect(posted.at(-1)).toMatchObject({ type: "status", error: true });
    expect(serialize([canvas])).toBe(current);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});
