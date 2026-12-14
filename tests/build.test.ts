import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, test, vi } from "vitest";
import manifest from "../manifest.json";
import { createProgramStream } from "../src/language";
import { FigmaMock } from "../src/figma-mock";
import type { PluginMessage } from "../src/protocol";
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
    expect(manifest.networkAccess.allowedDomains).toContain("https://api.openai.com");
    expect(manifest.networkAccess.devAllowedDomains).toContain("http://localhost:11434");
    const code = readFileSync(join(output, basename(manifest.main)), "utf8");
    // Desktop scans raw text, including comments, before running the sandbox.
    expect(code).not.toMatch(/\bimport\s*\(/);
    const html = readFileSync(join(output, basename(manifest.ui)), "utf8");
    const source = /<textarea id="program"[^>]*>([\s\S]+?)<\/textarea>/.exec(html)?.[1];
    const script = /<script>([\s\S]+?)<\/script>/.exec(html)?.[1];
    if (!source || !script) throw new Error("The built iframe must contain a sample and a submit handler");

    const figma = new FigmaMock();
    const posted: PluginMessage[] = [];
    const ui: { onmessage?: (message: unknown) => Promise<void>; postMessage: (message: PluginMessage) => void } = {
      postMessage: (message) => posted.push(message),
    };
    const showUI = vi.fn();
    runInNewContext(code, { figma: Object.assign(figma, { showUI, ui }), __html__: html });
    expect(showUI).toHaveBeenCalledWith(html, expect.objectContaining({ themeColors: true }));
    if (!ui.onmessage) throw new Error("The plugin didn't register a message handler");

    function element() {
      const children: unknown[] = [];
      return {
        children, hidden: false, textContent: "",
        append(...nodes: unknown[]) { children.push(...nodes); },
        replaceChildren(...nodes: unknown[]) { children.splice(0, children.length, ...nodes); },
        addEventListener() {},
        setAttribute() {},
      };
    }
    const diagnostics = element();
    const fields: Record<string, { addEventListener?: unknown; value?: string; disabled?: boolean; textContent?: string; dataset?: Record<string, string> }> = {
      "new-page": { addEventListener() {} }, "at-selection": { addEventListener() {} },
      clear: { addEventListener() {} }, detach: { addEventListener() {} },
      diagnostics, "tool-activity": element(), fields: element(), "state-values": {}, "base-url": {}, model: {}, "api-key": {}, "settings-status": {},
      settings: { addEventListener() {} },
      chat: { addEventListener: (_event: string, handler: typeof submit) => { startChat = handler; } },
      prompt: {},
      "apply-patch": { addEventListener() {} }, "generate-patch": { addEventListener: (_event: string, handler: typeof submit) => { startEdit = handler; } },
      generate: {}, cancel: { addEventListener() {} },
      render: { addEventListener: (_event: string, handler: (event: { preventDefault(): void }) => void) => { submit = handler; } },
      program: { value: source },
      theme: { value: "light", addEventListener() {} },
      submit: { disabled: false },
      status: { textContent: "", dataset: { error: "" } },
    };
    let submit: ((event: { preventDefault(): void }) => void) | undefined;
    let startChat: typeof submit;
    let startEdit: typeof submit;
    const generated = 'root = TextContent("Café ✨")';
    const response = [
      ']]>openui:content?library=test\r\nroot = TextContent("Old version")',
      ']]>openui:content\n' + generated,
      '\n]]>openui:context\n{"internal":true}\n]]>openui:end\n',
    ].map((content) => `data: {"choices":[\r\ndata: ${JSON.stringify({ delta: { content } })}]}\r\n\r\n`).join("");
    const bytes = new TextEncoder().encode(response + "data: [DONE]\r\n\r\n");
    const request = vi.fn<typeof fetch>(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: generated } }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    request.mockResolvedValueOnce(new Response(new ReadableStream({
      start(stream) {
        for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
        stream.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    let receive: ((event: { source: unknown; data: unknown }) => void) | undefined;
    const requests: unknown[] = [];
    const parent = { postMessage: (message: { pluginMessage: unknown }) => { requests.push(message.pluginMessage); } };
    const window = { addEventListener: (_event: string, handler: typeof receive) => { receive = handler; } };
    runInNewContext(script, {
      document: {
        getElementById: (id: string) => id === "examples" ? { append() {} } : fields[id],
        createElement: element,
        createTextNode: (text: string) => text,
      },
      parent,
      window,
      crypto, URL, AbortController, TextDecoder, atob, setTimeout, clearTimeout, fetch: request,
    });
    if (!submit || !receive) throw new Error("The iframe didn't register both event handlers");

    submit({ preventDefault() {} });
    expect(fields.submit.disabled).toBe(true);
    expect(requests[0]).toEqual({ type: "get-settings", channel: expect.any(String) });
    const { channel } = requests[0] as { channel: string };
    await ui.onmessage(requests[0]);
    expect(posted.at(-1)).toMatchObject({ type: "settings", saved: false });
    const settings = { baseUrl: "http://localhost:11434/v1", model: "local", apiKey: "example" };
    await ui.onmessage({ type: "save-settings", settings });
    expect(posted.at(-1)).toEqual({ type: "settings", settings, saved: true, channel });
    await ui.onmessage({ type: "get-settings" });
    expect(posted.at(-1)).toEqual({ type: "settings", settings, saved: false, channel });
    await ui.onmessage(requests.at(-1));
    expect(posted.at(-1)).toMatchObject({ type: "status", error: false });
    const [canvas] = figma.currentPage.children;
    if (canvas?.type !== "FRAME") throw new Error("Expected a canvas frame");
    expect(serialize([canvas])).toContain("Project overview");
    expect(figma.viewport.lastZoom).toEqual([canvas]);

    // Desktop relays responses with a source different from the iframe parent.
    const responseStatus = posted.at(-1);
    for (const other of [undefined, "previous-panel"]) {
      receive({ source: parent, data: { pluginMessage: { ...responseStatus, channel: other } } });
      expect(fields.submit.disabled).toBe(true);
    }
    receive({ source: null, data: { pluginMessage: responseStatus } });
    expect(fields.submit.disabled).toBe(false);
    expect(fields.status.textContent).toBe("Rendered on the current page.");

    // A rejected paste must release the panel for the next replay.
    const previous = serialize([canvas]);
    fields.program.value = "invalid";
    const start = posted.length;
    submit({ preventDefault() {} });
    expect(fields.generate.disabled).toBe(true);
    await ui.onmessage(requests.at(-1));
    for (const pluginMessage of posted.slice(start)) receive({ source: null, data: { pluginMessage } });
    expect(fields.status.dataset?.error).toBe("true");
    expect(fields.generate.disabled).toBe(false);
    expect(fields.submit.disabled).toBe(false);
    expect(serialize([canvas])).toBe(previous);

    await ui.onmessage({ type: "render", source: 'root = TextContent("Edited")', theme: "dark" });
    expect(figma.currentPage.children).toEqual([canvas]);
    expect(serialize([canvas])).toContain("Edited");
    const current = serialize([canvas]);
    await ui.onmessage({ type: "render", source: "invalid", theme: "dark" });
    expect(posted.at(-1)).toMatchObject({ type: "status", error: true });
    expect(serialize([canvas])).toBe(current);

    await ui.onmessage({ type: "stream-start", id: 2, theme: "light" });
    const stream = createProgramStream();
    const first = 'root = Stack([fixed, later])\nfixed = TextContent("Retain me")\n';
    await ui.onmessage({ type: "stream-preview", id: 2, root: stream.push(first).root });
    const staged = figma.currentPage.children[1];
    const stack = staged?.type === "FRAME" ? staged.children[0] : undefined;
    if (stack?.type !== "FRAME") throw new Error("Expected a stream root frame");
    expect(serialize([canvas])).toBe(current);
    const [fixed] = stack.children;
    const last = 'later = TextContent("Arrived")';
    await ui.onmessage({ type: "stream-preview", id: 1, root: stream.push(last).root });
    expect(stack.children).toEqual([fixed]);
    await ui.onmessage({ type: "stream-preview", id: 2, root: stream.end().root });
    const [, later] = stack.children;
    await ui.onmessage({ type: "stream-end", id: 2, source: first + last, outcome: "complete" });
    expect(figma.currentPage.children).toEqual([canvas]);
    expect(staged.removed).toBe(true);
    expect(fixed.removed).toBe(true);
    expect(later.removed).toBe(true);
    expect(serialize([canvas])).toContain("Retain me");
    expect(serialize([canvas])).toContain("Arrived");
    const committedStack = canvas.children[0];
    if (committedStack?.type !== "FRAME") throw new Error("Expected a committed root frame");
    const committedChildren = [...committedStack.children];
    expect(posted.at(-1)).toEqual({ type: "stream-finished", id: 2, channel });

    if (!startChat) throw new Error("The iframe didn't register the chat handler");
    fields.prompt.value = "Design a status screen";
    startChat({ preventDefault() {} });
    await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({ type: "stream-end", id: 1, outcome: "complete" }));
    expect(requests.at(-1)).toMatchObject({ source: generated });
    expect(fields.program.value).toBe(generated);
    expect(fields.generate.disabled).toBe(true);
    receive({ source: null, data: { pluginMessage: { type: "stream-finished", id: 1, channel: "stale" } } });
    expect(fields.generate.disabled).toBe(true);
    receive({ source: null, data: { pluginMessage: { type: "stream-finished", id: 1, channel } } });
    expect(fields.generate.disabled).toBe(false);
    receive({ source: parent, data: { pluginMessage: {
      type: "to-assistant", channel, action: { source: generated, text: "Add detail", context: { section: "status" }, formName: "details" },
    } } });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const followUp = JSON.parse(String(request.mock.calls[1][1]?.body));
    expect(followUp.messages.slice(1)).toEqual([
      { role: "user", content: "Design a status screen" },
      { role: "assistant", content: generated },
      { role: "user", content: 'Add detail\n\nContext: {"section":"status"}\n\nForm name: "details"' },
    ]);
    await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({ type: "stream-end", id: 2, outcome: "complete" }));

    receive({ source: null, data: { pluginMessage: { type: "stream-finished", id: 2, channel } } });
    const latestState = posted.filter((message) => message.type === "canvas-state").at(-1);
    receive({ source: {}, data: { pluginMessage: latestState } });
    expect(fields["generate-patch"].disabled).toBe(false);
    if (!startEdit) throw new Error("The iframe didn't register the edit handler");
    const delta = 'later = TextContent("Refined")';
    request.mockResolvedValueOnce(new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    const requestOffset = requests.length;
    const replyOffset = posted.length;
    fields.prompt.value = "Refine the late label";
    startEdit({ preventDefault() {} });
    await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({ type: "stream-end", id: 3, outcome: "complete" }));
    expect(requests.slice(requestOffset)).toEqual([
      { type: "stream-start", id: 3, theme: "light", patchSession: latestState?.session },
      { type: "stream-end", id: 3, source: delta, outcome: "complete" },
    ]);
    const edit = JSON.parse(String(request.mock.calls[2][1]?.body));
    expect(edit.messages).toEqual([
      { role: "system", content: expect.stringContaining("## Edit Mode") },
      { role: "assistant", content: first + last },
      { role: "user", content: "Refine the late label" },
    ]);
    for (const message of requests.slice(requestOffset)) await ui.onmessage(message);
    for (const pluginMessage of posted.slice(replyOffset)) receive({ source: parent, data: { pluginMessage } });
    expect(fields.program.value).toContain(delta);
    expect(committedStack.children).toEqual(committedChildren);
    expect(serialize([canvas])).toContain("Refined");

    const invalid = "root = BadWidget()";
    request.mockResolvedValueOnce(new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: invalid } }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    const invalidRequestOffset = requests.length;
    const invalidReplyOffset = posted.length;
    fields.prompt.value = "Replace the layout";
    startEdit({ preventDefault() {} });
    await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({ type: "stream-end", id: 4, source: invalid }));
    for (const message of requests.slice(invalidRequestOffset)) await ui.onmessage(message);
    for (const pluginMessage of posted.slice(invalidReplyOffset)) receive({ source: parent, data: { pluginMessage } });
    expect(fields.program.value).toBe(invalid);
    expect(fields.status.dataset?.error).toBe("true");
    expect(committedStack.children).toEqual(committedChildren);
    expect(serialize([canvas])).toContain("Refined");
    expect(diagnostics.children).toContainEqual(expect.objectContaining({
      children: expect.arrayContaining([expect.objectContaining({ textContent: "unknown-component · root" })]),
    }));

    await ui.onmessage({ type: "render", source: 'root = Stack([typo])\ntypo = BadWidget()', theme: "light" });
    const pluginMessage = posted.filter((message) => message.type === "diagnostics").at(-1);
    receive({ source: parent, data: { pluginMessage } });
    expect(diagnostics.hidden).toBe(false);
    expect(diagnostics.children).toContainEqual(expect.objectContaining({
      children: expect.arrayContaining([
        expect.objectContaining({ textContent: "unknown-component · typo" }),
        expect.objectContaining({ textContent: expect.stringContaining("Stack") }),
      ]),
    }));

    await ui.onmessage({
      type: "render",
      source: 'root = Stack([Input("site", null, null, {url: true})])',
      theme: "light",
    });
    const fieldState = () => posted.filter((message) => message.type === "canvas-state").at(-1)!;
    const { session, fields: [site] } = fieldState();
    await ui.onmessage({ type: "edit-field", session, field: site.id, value: "https://example.com:443/path" });
    expect(fieldState().fields[0]).toMatchObject({ value: "https://example.com:443/path" });
    expect(fieldState().fields[0].error).toBeUndefined();
    await ui.onmessage({ type: "edit-field", session, field: site.id, value: "mailto:someone@example.com" });
    expect(fieldState().fields[0].error).toBe("Please enter a valid URL");

    const firstImage = "https://images.unsplash.com/red.png";
    const brokenImage = "https://images.unsplash.com/missing.png";
    const embeddedImage = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
    const red = Uint8Array.from(Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64",
    ));
    request.mockImplementation(async (url) => url === firstImage ? new Response(red) : new Response(null, { status: 404 }));
    const imageSource = `root = Stack([red, blue, red, missing])
red = ImageBlock("${firstImage}", "Red sample")
blue = ImageBlock("${embeddedImage}", "Blue sample")
missing = ImageBlock("${brokenImage}", "Missing sample")
`;
    const imageReplyOffset = posted.length;
    await ui.onmessage({ type: "stream-start", id: 5, theme: "light" });
    await ui.onmessage({ type: "stream-preview", id: 5, root: createProgramStream().push(imageSource).root });
    expect(posted.slice(imageReplyOffset).filter((message) => message.type === "load-image")).toEqual([]);
    const rectangle = (index: number, parent = canvas) => {
      const root = parent.children[0];
      const component = root?.type === "FRAME" ? root.children[index] : undefined;
      const wrapper = component?.type === "FRAME" ? component.children[0] : undefined;
      const node = wrapper?.type === "FRAME" ? wrapper.children[0] : undefined;
      if (node?.type !== "RECTANGLE") throw new Error("Expected an image rectangle");
      return node;
    };
    const imageFill = (node: ReturnType<typeof rectangle>) =>
      node.fills.find((paint) => paint.type === "IMAGE")?.imageHash;
    const preview = figma.currentPage.children[1];
    if (preview?.type !== "FRAME") throw new Error("Expected a preview frame");
    const placeholder = imageFill(rectangle(0, preview));
    expect(placeholder).toBeDefined();
    expect(imageFill(rectangle(1, preview))).toBe(placeholder);
    await ui.onmessage({ type: "stream-end", id: 5, source: imageSource, outcome: "complete" });
    expect(preview.removed).toBe(true);
    const redLayer = rectangle(0);
    const blueLayer = rectangle(1);
    expect(imageFill(redLayer)).toBe(placeholder);
    const loads = posted.slice(imageReplyOffset).filter((message) => message.type === "load-image");
    expect(loads.map(({ source }) => source)).toEqual([firstImage, embeddedImage, brokenImage]);
    const imageRequestOffset = requests.length;
    for (const pluginMessage of loads) receive({ source: parent, data: { pluginMessage } });
    await vi.waitFor(() => expect(requests).toHaveLength(imageRequestOffset + 3));
    for (const message of requests.slice(imageRequestOffset)) await ui.onmessage(message);
    expect(request).toHaveBeenCalledWith(firstImage, { credentials: "omit", referrerPolicy: "no-referrer" });
    const redFill = imageFill(redLayer);
    const blueFill = imageFill(blueLayer);
    expect(new Set([redFill, blueFill, placeholder]).size).toBe(3);
    expect(imageFill(rectangle(2))).toBe(redFill);
    expect(imageFill(rectangle(3))).toBe(placeholder);
    expect(redLayer.getPluginData("imageAlt")).toBe("Red sample");
    expect(blueLayer.getPluginData("imageAlt")).toBe("Blue sample");
    const patchReplyOffset = posted.length;
    await ui.onmessage({
      type: "apply-patch", session: fieldState().session, source: `red = ImageBlock("${embeddedImage}", "Updated alt")`,
    });
    expect(rectangle(0)).toBe(redLayer);
    expect(imageFill(redLayer)).toBe(blueFill);
    expect(redLayer.getPluginData("imageAlt")).toBe("Updated alt");
    expect(posted.slice(patchReplyOffset).some((message) => message.type === "load-image")).toBe(false);

    for (const [source, expected] of [
      ['root = TextContent("old")\nroot = TextContent("new', "new"],
      ['$label = "one"\nroot = TextContent($label)\n$label = "two', "two"],
    ]) {
      await ui.onmessage({ type: "stream-start", id: 6, theme: "light" });
      await ui.onmessage({ type: "stream-end", id: 6, source, outcome: "complete" });
      expect(serialize(figma.currentPage.children)).toContain(JSON.stringify(expected));
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});
