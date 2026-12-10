import { generateSystemPrompt } from "@openuidev/lang-core";
import { components, componentGroups, promptOptions, root } from "../default-library/spec.json";
import type { EndpointSettings } from "../protocol";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export const systemPrompt = generateSystemPrompt({
  library: { components, componentGroups, root },
  promptOptions: { ...promptOptions, bindings: true },
});

export function completionUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("Enter a valid endpoint base URL.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTPS base URL or an HTTP localhost URL without credentials, query, or fragment.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions") ? path : `${path}/chat/completions`;
  return url.href;
}

async function* eventData(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    let done = false;
    while (!done) {
      const next = await reader.read();
      done = next.done;
      buffer += decoder.decode(next.value, { stream: !done });
      // Keep a trailing CR until the next read in case it is part of CRLF.
      const lines = buffer.split(done ? /\r\n|\r|\n/ : /\r\n|\r(?!$)|\n/);
      buffer = lines.pop() ?? "";
      if (done && buffer) lines.push(buffer, "");
      for (const line of lines) {
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (!line && data.length) {
          yield data.join("\n");
          data = [];
        }
      }
    }
    if (data.length) yield data.join("\n");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

interface CompletionEvent {
  error?: { message?: string };
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
}

export async function* chatTokens(
  settings: EndpointSettings,
  history: ChatMessage[],
  signal: AbortSignal,
  request: typeof fetch = fetch,
): AsyncGenerator<string> {
  if (!settings.model.trim()) throw new Error("Enter a model in endpoint settings.");
  const url = completionUrl(settings.baseUrl);
  const headers = { "Content-Type": "application/json", Accept: "text/event-stream" };
  const response = await request(url, {
    method: "POST",
    headers: settings.apiKey ? { ...headers, Authorization: `Bearer ${settings.apiKey}` } : headers,
    body: JSON.stringify({
      model: settings.model,
      messages: [{ role: "system", content: systemPrompt }, ...history],
      stream: true,
    }),
    signal,
    redirect: "error",
  }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    throw new Error("Could not reach the endpoint. Check the URL, Figma network permissions, and the provider’s browser CORS support.");
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const detail = payload?.error?.message;
    throw new Error(`Endpoint returned HTTP ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}.`);
  }
  if (!response.body) throw new Error("The endpoint returned an empty response body.");
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new Error("The endpoint did not return an SSE stream.");
  }

  let finished = false;
  for await (const data of eventData(response.body)) {
    if (data.trim() === "[DONE]") return;
    let event: CompletionEvent;
    try {
      event = JSON.parse(data) as CompletionEvent;
    } catch {
      throw new Error("The endpoint sent an invalid SSE message.");
    }
    if (event?.error) throw new Error(event.error.message || "The endpoint reported a streaming error.");
    const choice = event?.choices?.[0];
    if (typeof choice?.delta?.content === "string" && choice.delta.content) yield choice.delta.content;
    if (choice?.finish_reason === "length") throw new Error("The response reached the model’s output limit.");
    if (choice?.finish_reason === "content_filter") throw new Error("The provider filtered the response.");
    if (choice?.finish_reason) finished = true;
  }
  if (!finished) throw new Error("The endpoint closed the stream before sending a completion signal.");
}
