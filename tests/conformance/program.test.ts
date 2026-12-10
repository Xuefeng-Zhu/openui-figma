import { isDeepStrictEqual } from "node:util";
import {
  createParser, createStore, createStreamingParser, evaluate, evaluateRoot, isElementNode,
  isReactiveAssign, jsonToOpenUI, mergeStatements, parseStructuredRules, validate,
  type ASTNode, type ActionStep, type EvaluationContext, type OpenUIError, type ParseResult,
} from "@openuidev/lang-core";
import { expect, test } from "vitest";
import { z } from "zod/v4";
import { dict, exists, fixtureIds, isRecord, library, read, readJson, spec } from "./fixtures";

const parser = createParser(spec.schema, spec.root);
const upper = spec.schema.functions?.Upper;
if (!upper) throw new Error("The fixture library must declare Upper");
const functions = {
  Upper: { ...upper, fn: ({ text }: Record<string, unknown>) => String(text ?? "").toUpperCase() },
};
const expectedProgram = z.object({
  root: z.unknown(),
  errors: z.array(dict),
  unresolved: z.array(z.string()),
  orphans: z.array(z.string()),
  incomplete: z.boolean(),
  state: dict.optional(),
  statements: z.array(z.string()).optional(),
  errorObjects: z.array(dict).optional(),
});

function summarizeStep(step: ActionStep, evalAst: (node: ASTNode) => unknown) {
  switch (step.type) {
    case "continue_conversation":
      return { action: "ToAssistant", args: step.context == null ? [step.message] : [step.message, step.context] };
    case "open_url": return { action: "OpenUrl", args: [step.url] };
    case "set": return { action: "Set", args: [step.target, evalAst(step.valueAST) ?? null] };
    case "reset": return { action: "Reset", args: step.targets };
    case "run": return { action: "Run", args: [step.statementId] };
    case "custom_action": {
      const keys = Object.keys(spec.schema.actions?.[step.name]?.params.properties ?? step.params);
      return { action: step.name, args: keys.map((key) => summarize(step.params[key], evalAst)) };
    }
  }
}

function summarize(value: unknown, evalAst: (node: ASTNode) => unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => summarize(item, evalAst));
  if (isElementNode(value)) {
    const props = Object.entries(value.props)
      .map(([key, prop]) => [key, summarize(prop, evalAst)])
      .filter(([, prop]) => prop != null);
    return { type: value.typeName, props: Object.fromEntries(props) };
  }
  if (isReactiveAssign(value)) return { $binding: value.target };
  if (!isRecord(value)) return value ?? null;
  if (Array.isArray(value.steps) && value.steps.every((step) => isRecord(step) && typeof step.type === "string")) {
    // Action plans here come from evaluateRoot, never directly from fixture JSON.
    return { actions: (value.steps as ActionStep[]).map((step) => summarizeStep(step, evalAst)) };
  }
  return Object.fromEntries(Object.entries(value).map(([key, prop]) => [key, summarize(prop, evalAst)]));
}

function evaluateProgram(result: ParseResult) {
  const store = createStore();
  store.initialize(result.stateDeclarations, {});
  const ctx: EvaluationContext = {
    getState: (name) => store.get(name) ?? null,
    resolveRef: (name) => {
      const query = result.queryStatements.find((statement) => statement.statementId === name);
      if (query) return query.defaultsAST ? evaluate(query.defaultsAST, ctx) : null;
      return result.mutationStatements.some((statement) => statement.statementId === name)
        ? { status: "idle", data: null, error: null }
        : null;
    },
    functions,
    actions: spec.schema.actions,
  };
  const runtimeErrors: OpenUIError[] = [];
  const tree = evaluateRoot(result, { ctx, library, store, errors: runtimeErrors });
  return {
    tree,
    root: summarize(tree, (node) => evaluate(node, ctx)),
    errorObjects: [
      ...result.meta.errors.map((error) => ({ source: "parser", ...error, path: error.path || undefined })),
      ...runtimeErrors.map((error) => ({ ...error })),
    ],
  };
}

function expectClaims(expected: Record<string, unknown>[], actual: Record<string, unknown>[]) {
  const remaining = [...actual];
  const ordered = [...expected].sort((a, b) => Object.keys(b).length - Object.keys(a).length);
  for (const claim of ordered) {
    const index = remaining.findIndex((item) => {
      const listed = Object.fromEntries(Object.keys(claim).map((key) => [key, item[key] ?? null]));
      return isDeepStrictEqual(claim, listed);
    });
    expect(index, `Expected ${JSON.stringify(claim)} in ${JSON.stringify(remaining)}`).toBeGreaterThanOrEqual(0);
    remaining.splice(index, 1);
  }
}

function check(id: string, result: ParseResult, expected: z.infer<typeof expectedProgram>, statements?: string[]) {
  const { tree, root, errorObjects } = evaluateProgram(result);
  const errors = errorObjects.map(({ code, statementId }) => ({ code, statementId }));
  expect(root).toEqual(expected.root);
  expect(errors).toHaveLength(expected.errors.length);
  expectClaims(expected.errors, errors);
  expect(new Set(result.meta.unresolved)).toEqual(new Set(expected.unresolved));
  expect(new Set(result.meta.orphaned)).toEqual(new Set(expected.orphans));
  expect(result.meta.incomplete).toBe(expected.incomplete);
  if (expected.state) expect(result.stateDeclarations).toEqual(expected.state);
  if (expected.statements) expect(statements).toEqual(expected.statements);
  if (expected.errorObjects) expectClaims(expected.errorObjects, errorObjects);
  if (id.includes("-roundtrip-")) {
    expect(tree).not.toBeNull();
    if (tree) expect(evaluateProgram(parser.parse(jsonToOpenUI(tree, library))).root).toEqual(expected.root);
  }
}

if (fixtureIds.length < 59) throw new Error(`Expected at least 59 OpenUI program fixtures, found ${fixtureIds.length}`);

for (const id of fixtureIds) {
  test(id, () => {
    if (exists(id, "validation.json")) {
      const fixture = z.object({
        cases: z.array(z.object({ rules: z.unknown(), value: z.unknown(), valid: z.boolean() })),
      }).parse(readJson(id, "validation.json"));
      for (const { rules, value, valid } of fixture.cases) {
        expect(validate(value, parseStructuredRules(rules)) === undefined, JSON.stringify({ rules, value })).toBe(valid);
      }
      return;
    }
    const expected = expectedProgram.parse(readJson(id, "expected.json"));
    if (exists(id, "chunks.json")) {
      const chunks = z.array(z.string()).parse(readJson(id, "chunks.json"));
      const stream = createStreamingParser(spec.schema, spec.root);
      for (const chunk of chunks) stream.push(chunk);
      check(id, stream.getResult(true), expected);
      check(id, parser.parse(chunks.join("")), expected);
      return;
    }
    const input = read(id, "input.oui");
    const merged = exists(id, "patch.oui") ? mergeStatements(input, read(id, "patch.oui")) : input;
    const statements = merged.split("\n").flatMap((line) => /^(\$?\w+)\s*=(?!=)/.exec(line)?.[1] ?? []);
    check(id, parser.parse(merged), expected, statements);
  });
}
