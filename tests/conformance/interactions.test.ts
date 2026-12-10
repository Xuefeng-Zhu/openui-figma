import { isDeepStrictEqual } from "node:util";
import { isElementNode, resolveStateField, type ActionEvent } from "@openuidev/lang-core";
import { createRendererRuntime, type RendererView } from "@openuidev/lang-core/runtime";
import { expect, test } from "vitest";
import { z } from "zod/v4";
import { dict, exists, fixtureIds, isRecord, library, read, readJson } from "./fixtures";

const toolStep = z.object({ tool: z.string(), result: z.unknown() });
const interactionFixture = z.object({
  interactions: z.array(z.union([
    toolStep,
    z.object({ click: z.string() }),
    z.object({ type: z.tuple([z.string(), z.string()]) }),
  ])),
  expected: z.object({
    events: z.array(dict).default([]),
    state: dict.default({}),
    toolCalls: z.array(dict).optional(),
  }),
});

type Plan = NonNullable<Parameters<RendererView["triggerAction"]>[2]>;

function findHandlers(view: RendererView, root: unknown) {
  const click = new Map<string, () => Promise<void>>();
  const type = new Map<string, (text: string) => void>();
  function visit(value: unknown, form?: string) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, form);
      return;
    }
    if (!isElementNode(value)) return;
    const { typeName, statementId, props } = value;
    if (typeName === "Form") {
      visit(props.children, typeof props.name === "string" ? props.name : undefined);
    } else if (typeName === "Input" && statementId && typeof props.name === "string") {
      const name = props.name;
      const field = resolveStateField(
        name, props.value, view.store, view.evaluationContext,
        (key) => view.getFieldValue(form, key),
        (key, next) => view.setFieldValue(form, "input", key, next),
      );
      type.set(statementId, (text) => field.setValue(text));
    } else if (typeName === "Button" && statementId && typeof props.label === "string") {
      const label = props.label;
      // The runtime supplies the ActionPlan when evaluating this component prop.
      const action = isRecord(props.action) ? props.action as Plan : undefined;
      click.set(statementId, () => view.triggerAction(label, form, action));
    } else {
      for (const child of Object.values(props)) visit(child, form);
    }
  }
  visit(root);
  return { click, type };
}

const interactionIds = fixtureIds.filter((id) => exists(id, "interactions.json"));
if (interactionIds.length < 12) throw new Error(`Expected at least 12 OpenUI interaction fixtures, found ${interactionIds.length}`);

for (const id of interactionIds) {
  test(id, async () => {
    const { interactions, expected } = interactionFixture.parse(readJson(id, "interactions.json"));
    const program = read(id, "input.oui");
    const events: ActionEvent[] = [];
    const toolCalls: { tool: string; args: Record<string, unknown> }[] = [];
    const tools: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
    function register({ tool, result }: z.infer<typeof toolStep>) {
      tools[tool] = async (args) => {
        toolCalls.push({ tool, args });
        return result;
      };
    }

    let index = 0;
    for (const step of interactions) {
      if (!("tool" in step)) break;
      register(step);
      index++;
    }

    const runtime = createRendererRuntime({
      library,
      toolProvider: () => tools,
      callbacks: () => ({ onAction: (event) => events.push(event), onError: () => {} }),
    });
    let frame = runtime.render(program, false);
    let scheduled: Promise<void> | undefined;
    function render() {
      frame = runtime.render(program, false);
      runtime.commit();
      frame = runtime.render(program, false);
    }
    const unsubscribe = runtime.subscribe(() => {
      if (scheduled) return;
      scheduled = Promise.resolve().then(() => {
        scheduled = undefined;
        render();
      });
    });
    async function settle() {
      // The reference runner allows query promises and their scheduled renders to finish.
      for (let turn = 0; turn < 5; turn++) {
        await new Promise((done) => setTimeout(done, 0));
        while (scheduled) await scheduled;
      }
    }

    try {
      runtime.mount();
      render();
      await settle();
      for (const step of interactions.slice(index)) {
        if ("tool" in step) {
          register(step);
          continue;
        }
        const handlers = findHandlers(frame.view, frame.tree.root);
        if ("type" in step) {
          const [statement, text] = step.type;
          const handler = handlers.type.get(statement);
          if (!handler) throw new Error(`No input rendered for ${statement}`);
          handler(text);
        } else {
          const handler = handlers.click.get(step.click);
          if (!handler) throw new Error(`No button rendered for ${step.click}`);
          await handler();
        }
        await settle();
      }
      expect(events).toHaveLength(expected.events.length);
      expected.events.forEach((wanted, at) => {
        const actual = Object.fromEntries(Object.entries(events[at]));
        const listed = Object.fromEntries(Object.keys(wanted).map((key) => [key, actual[key] ?? null]));
        expect(listed).toEqual(wanted);
      });
      for (const [key, value] of Object.entries(expected.state)) {
        expect(frame.view.store.get(key), key).toEqual(value);
      }
      const deduplicated = toolCalls.filter((call, at) => at === 0 || !isDeepStrictEqual(call, toolCalls[at - 1]));
      if (expected.toolCalls) expect(deduplicated).toEqual(expected.toolCalls);
    } finally {
      unsubscribe();
      if (scheduled) await scheduled;
      runtime.unmount();
    }
  });
}
