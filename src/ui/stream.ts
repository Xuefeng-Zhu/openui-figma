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
  const parser = patchSession === undefined ? createProgramStream(spec, functions) : undefined;
  let source = "";
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: string | undefined;
  send({ type: "stream-start", id, theme, ...(patchSession === undefined ? {} : { patchSession }) });

  function flush(publish: boolean) {
    timer = undefined;
    if (!pending || !parser) return;
    try {
      const { root, errors } = parser.push(pending);
      if (publish) send({ type: "stream-preview", id, root, diagnostics: errors });
    } catch (error) {
      failure = error instanceof Error ? error.message : "Could not parse the streamed program.";
      send({ type: "stream-preview", id, root: null, diagnostics: [{
        source: "parser", code: "parse-exception", message: failure,
        hint: "Check the syntax near the end of the response.",
      }] });
      controller.abort();
    }
    pending = "";
  }

  try {
    for await (const chunk of tokens) {
      if (controller.signal.aborted) break;
      source += chunk;
      if (parser) {
        pending += chunk;
        timer ??= setTimeout(() => flush(true), 80);
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) failure = error instanceof Error ? error.message : "The stream failed.";
  } finally {
    clearTimeout(timer);
    if (!failure) flush(false);
  }
  const outcome = failure ? "failed" : controller.signal.aborted ? "cancelled" : "complete";
  send({ type: "stream-end", id, source, outcome });
  return { source, error: failure };
}
