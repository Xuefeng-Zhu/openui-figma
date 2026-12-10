import { expect, test, vi } from "vitest";
import { FigmaMock } from "../src/figma-mock";
import { evaluateProgram } from "../src/language";
import type { PanelMessage } from "../src/protocol";
import { FigmaRenderer } from "../src/renderer";
import { recordings } from "../src/ui/recordings";
import { replayTokens } from "../src/ui/replay";
import { streamProgram } from "../src/ui/stream";
import { serialize } from "./serialize";

test.each(recordings)("$name replays an intact OpenUI program with no network request", async ({ trace }) => {
  vi.useFakeTimers();
  try {
    const messages: PanelMessage[] = [];
    const controller = new AbortController();
    const completion = streamProgram(1, "light", replayTokens(trace, controller.signal), controller,
      (message) => messages.push(message));
    await vi.advanceTimersByTimeAsync(trace[0][0] - 1);
    expect(messages.map(({ type }) => type)).toEqual(["stream-start"]);
    await vi.runAllTimersAsync();
    const { source, error } = await completion;
    expect(error).toBeUndefined();
    expect(source).toBe(trace.map(([, chunk]) => chunk).join(""));
    const final = evaluateProgram(source);
    expect(final.errors).toEqual([]);
    expect(final.result.meta.errors).toEqual([]);
    expect(final.root).toBeTruthy();
    expect(messages.at(-1)).toMatchObject({ type: "stream-end", outcome: "complete", source });

    const mock = new FigmaMock();
    const renderer = new FigmaRenderer(mock);
    let firstCanvas;
    let firstRoot;
    const previews = messages.filter((message) => message.type === "stream-preview");
    expect(previews.length).toBeGreaterThan(3);
    for (const { root } of previews) {
      const canvas = await renderer.render(root, { streaming: true });
      firstCanvas ??= canvas;
      firstRoot ??= canvas?.children[0];
      expect(canvas).toBe(firstCanvas);
      expect(canvas?.children[0]).toBe(firstRoot);
    }
    const canvas = await renderer.render(final.root);
    expect(canvas?.children[0]).toBe(firstRoot);
    const batch = new FigmaMock();
    await new FigmaRenderer(batch).render(final.root);
    expect(serialize(mock.currentPage.children)).toBe(serialize(batch.currentPage.children));
  } finally {
    vi.useRealTimers();
  }
});

test("cancel wakes an offline replay immediately", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const iterator = replayTokens(recordings[0].trace, controller.signal);
    const reading = iterator.next();
    controller.abort();
    await expect(reading).resolves.toMatchObject({ done: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
