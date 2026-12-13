import { parseMessage } from "@openuidev/lang-core";
import { createProgramStream } from "../language";
import type { FunctionImplementations, LibraryDescription } from "../library";
import type { PanelMessage } from "../protocol";
import type { Theme } from "../renderer/view";

export async function streamProgram(
  id: number,
  theme: Theme,
  tokens: AsyncIterable<string>,
  controller: AbortController,
  send: (message: PanelMessage) => void,
  options: { spec?: LibraryDescription; functions?: FunctionImplementations; patchSession?: number } = {},
): Promise<{ source: string; error?: string }> {
  const { spec, functions, patchSession } = options;
  let parser = patchSession === undefined ? createProgramStream(spec, functions) : undefined;
  let raw = "";
  let parsed = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: string | undefined;
  send({ type: "stream-start", id, theme, ...(patchSession === undefined ? {} : { patchSession }) });

  function flush(content: string, publish: boolean) {
    timer = undefined;
    if (!parser || content === parsed) return;
    try {
      // A retry can replace statements already committed by the streaming parser.
      if (!content.startsWith(parsed)) {
        parser = createProgramStream(spec, functions);
        parsed = "";
      }
      const { root, errors } = parser.push(content.slice(parsed.length));
      parsed = content;
      if (publish) send({ type: "stream-preview", id, root, diagnostics: errors });
    } catch (error) {
      failure = error instanceof Error ? error.message : "Could not parse the streamed program.";
      send({ type: "stream-preview", id, root: null, diagnostics: [{
        source: "parser", code: "parse-exception", message: failure,
        hint: "Check the syntax near the end of the response.",
      }] });
      controller.abort();
    }
  }

  try {
    for await (const chunk of tokens) {
      if (controller.signal.aborted) break;
      raw += chunk;
      if (parser) {
        timer ??= setTimeout(() => flush(parseMessage(raw, { streaming: true }).content, true), 80);
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) failure = error instanceof Error ? error.message : "The stream failed.";
  } finally {
    clearTimeout(timer);
  }
  const { content: source } = parseMessage(raw, { streaming: !!failure || controller.signal.aborted });
  if (!failure && !controller.signal.aborted) flush(source, !parsed);
  const outcome = failure ? "failed" : controller.signal.aborted ? "cancelled" : "complete";
  send({ type: "stream-end", id, source, outcome });
  return { source, error: failure };
}
