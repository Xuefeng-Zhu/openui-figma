import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, vi } from "vitest";
import { defaultSettings } from "../src/protocol";
import { chatTokens, completionUrl } from "../src/ui/chat";
import { streamProgram } from "../src/ui/stream";
import type { PanelMessage } from "../src/protocol";

const encoder = new TextEncoder();
const history = [{ role: "user" as const, content: "Design a report" }];

function sse(...chunks: Uint8Array[]) {
  return new Response(new ReadableStream({
    start(stream) {
      for (const chunk of chunks) stream.enqueue(chunk);
      stream.close();
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

async function collect(tokens: AsyncIterable<string>) {
  const result: string[] = [];
  for await (const token of tokens) result.push(token);
  return result;
}

test("normalizes endpoint prefixes and preserves a full completion URL", () => {
  expect(completionUrl("http://localhost:11434/v1/")).toBe("http://localhost:11434/v1/chat/completions");
  expect(completionUrl("https://openrouter.ai/api/v1/chat/completions")).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(() => completionUrl("http://openrouter.ai/v1")).toThrow("HTTPS");
  expect(() => completionUrl("https://user:password@openrouter.ai/v1")).toThrow("without credentials");
});

test("posts the generated library prompt and decodes split SSE framing and UTF-8", async () => {
  const input = encoder.encode(
    ': keepalive\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"Café"}}]}\r\n\r\n' +
    'data: {"choices":[{"delta":{"content":" ☀"}}]}\n\n' +
    'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
  const request = vi.fn<typeof fetch>().mockResolvedValue(sse(...Array.from(input, (byte) => Uint8Array.of(byte))));
  const signal = new AbortController().signal;
  expect(await collect(chatTokens({ ...defaultSettings, apiKey: "test-key" }, history, signal, request))).toEqual(["Café", " ☀"]);
  expect(request).toHaveBeenCalledWith("https://api.openai.com/v1/chat/completions", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
    method: "POST",
    signal,
  }));
  const body = JSON.parse(String(request.mock.calls[0][1]?.body));
  expect(body).toMatchObject({
    model: defaultSettings.model, stream: true,
    messages: [{ role: "system", content: expect.stringContaining("CheckBoxGroup(") }, ...history],
  });
  expect(body.messages[0].content).toContain("@Set");
});

test("surfaces HTTP errors, streaming provider errors and interrupted responses", async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: { message: "Invalid API key" } }, { status: 401 }))
    .mockResolvedValueOnce(sse(encoder.encode('data: {"error":{"message":"Capacity reached"}}\n\n')))
    .mockResolvedValueOnce(sse(encoder.encode('data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n')));
  const next = () => collect(chatTokens(defaultSettings, history, new AbortController().signal, request));
  await expect(next()).rejects.toThrow("401: Invalid API key");
  await expect(next()).rejects.toThrow("Capacity reached");
  await expect(next()).rejects.toThrow("before sending a completion signal");
  expect(request.mock.calls[0][1]?.headers).not.toHaveProperty("Authorization");
});

test("batches token bursts, sends preview while waiting, and cancels with the partial source", async () => {
  vi.useFakeTimers();
  try {
    const sent: PanelMessage[] = [];
    const controller = new AbortController();
    async function* tokens() {
      yield "root = Stack([";
      yield "later])\n";
      await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    const task = streamProgram(7, "dark", tokens(), controller, (message) => sent.push(message));
    await vi.advanceTimersByTimeAsync(79);
    expect(sent.map(({ type }) => type)).toEqual(["stream-start"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.map(({ type }) => type)).toEqual(["stream-start", "stream-preview"]);
    controller.abort();
    await expect(task).resolves.toMatchObject({ source: "root = Stack([later])\n" });
    expect(sent.at(-1)).toMatchObject({ type: "stream-end", id: 7, outcome: "cancelled" });
  } finally {
    vi.useRealTimers();
  }
});

test("patch streaming buffers the full edit without publishing a preview program", async () => {
  const sent: PanelMessage[] = [];
  async function* reply() {
    yield 'title = TextContent("';
    yield 'Replacement")';
  }
  const result = await streamProgram(23, "dark", reply(), new AbortController(), (message) => sent.push(message), {
    patchSession: 8,
  });
  expect(sent).toEqual([
    { type: "stream-start", id: 23, theme: "dark", patchSession: 8 },
    { type: "stream-end", id: 23, source: 'title = TextContent("Replacement")', outcome: "complete" },
  ]);
  expect(result.source).toBe('title = TextContent("Replacement")');
});

test("previews replace earlier statements and hide split markers and context", async () => {
  vi.useFakeTimers();
  try {
    const sent: PanelMessage[] = [];
    const source = 'root = TextContent("Café ✨")';
    async function* tokens() {
      yield ']]>openui:content\nroot = TextContent("Old version")\nunused = TextContent("Old")';
      await vi.advanceTimersByTimeAsync(80);
      yield "]]>openui:cont";
      await vi.advanceTimersByTimeAsync(80);
      yield "ent?library=test\r\n" + source + "\n]]>openui:con";
      await vi.advanceTimersByTimeAsync(80);
      yield 'text\n{"internal":true}\n]]>openui:end\n';
      await vi.advanceTimersByTimeAsync(80);
    }
    const result = await streamProgram(4, "light", tokens(), new AbortController(), (message) => sent.push(message));
    expect(result.source).toBe(source);
    expect(sent).toMatchObject([
      { type: "stream-start" },
      { type: "stream-preview", root: { props: { text: "Old version" } }, diagnostics: [] },
      { type: "stream-preview", root: { props: { text: "Café ✨" } }, diagnostics: [] },
      { type: "stream-end", source, outcome: "complete" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ["explicit completion", "data: [DONE]\r\n\r\n", "complete"],
  ["finish reason followed by EOF", 'data: {"choices":[{"finish_reason":"stop"}]}\r\n\r\n', "complete"],
  ["truncated HTTP 200", "", "failed"],
])("chunked chat delivery handles %s", async (_, ending, outcome) => {
  const source = 'root = TextContent("Café ✨")';
  const body = ['root = TextContent("Old")', "]]>openui:content\n" + source, '\n]]>openui:context\n{"internal":true}\n]]>openui:end\n']
    .map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\r\n\r\n`).join("");
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "Content-Type": "text/event-stream", "Transfer-Encoding": "chunked" });
    response.write(body);
    response.end(ending);
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const settings = { ...defaultSettings, baseUrl: `http://localhost:${address.port}` };
    const controller = new AbortController();
    const sent: PanelMessage[] = [];
    const result = await streamProgram(9, "light", chatTokens(settings, history, controller.signal),
      controller, (message) => sent.push(message));
    expect(result.source).toBe(source);
    expect(sent.filter((message) => message.type === "stream-end")).toEqual([
      { type: "stream-end", id: 9, outcome, source },
    ]);
    if (outcome === "failed") expect(result.error).toContain("before sending a completion signal");
    else expect(result.error).toBeUndefined();
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("a burst that finishes before the batching timer still publishes a preview", async () => {
  const sent: PanelMessage[] = [];
  async function* tokens() {
    yield 'root = TextContent("f';
    yield 'ast")';
  }
  await streamProgram(1, "light", tokens(), new AbortController(), message => sent.push(message));
  expect(sent).toMatchObject([
    { type: "stream-start" },
    { type: "stream-preview", root: { props: { text: "fast" } } },
    { type: "stream-end", outcome: "complete" },
  ]);
});
