import { ACTION_STEPS, mergeStatements, walkAST, type ActionEvent, type OpenUIError, type ParseResult } from "@openuidev/lang-core";
import { createRendererRuntime, type RendererView } from "@openuidev/lang-core/runtime";
import type { FormValidation } from "./form-validation";
import { FigmaLibrary } from "./figma-library";
import { prepareInteractions } from "./interactions";
import { evaluateProgram } from "./language";
import type { FieldValue, ToolActivity } from "./protocol";

function toolActivity(result: ParseResult | null, view: RendererView): ToolActivity[] {
  const manager = view.queryManager;
  const snapshot = manager.getSnapshot();
  const errors = new Map(snapshot.__openui_errors.map((error) => [error.statementId, error.message]));
  const activity: ToolActivity[] = [];
  for (const { statementId: id } of result?.queryStatements ?? []) {
    const error = errors.get(id);
    if (snapshot.__openui_loading.includes(id)) activity.push({ id, kind: "Query", status: "loading" });
    else if (error) activity.push({ id, kind: "Query", status: "error", error });
  }
  for (const { statementId: id } of result?.mutationStatements ?? []) {
    const status = manager.getMutationResult(id)?.status;
    if (status && status !== "idle") activity.push({ id, kind: "Mutation", status, error: status === "error" ? errors.get(id) : undefined });
  }
  return activity;
}

type PatchResult = { status: "unchanged" | "applied" } | { status: "rejected"; errors: OpenUIError[] };

function canRenderAfterQuery(expression: ParseResult["rootExpression"]): boolean {
  let readsQuery = false;
  let hasComponent = false;
  if (expression) walkAST(expression, (node) => {
    if (node.k === "RuntimeRef" && node.refType === "query") readsQuery = true;
    if (node.k === "Comp" && node.mappedProps) hasComponent = true;
  });
  return readsQuery && hasComponent;
}

export class InteractiveProgram {
  private readonly runtime;
  private currentView?: RendererView;
  private mounted = false;
  private unsubscribe?: () => void;
  private errors: OpenUIError[] = [];
  private readonly validation: FormValidation = { edited: new Set(), submitted: new Set() };
  private edits: ReturnType<typeof prepareInteractions>["edits"] = new Map();

  constructor(
    readonly id: number, private currentSource: string, onAction: (event: ActionEvent, source: string) => void,
    private readonly library = new FigmaLibrary(),
  ) {
    this.runtime = createRendererRuntime({
      library: library.toRuntimeLibrary(),
      toolProvider: () => library.getToolProvider(),
      callbacks: () => ({ onAction: (event) => { if (this.mounted) onAction(event, this.source); }, onError: (errors) => { this.errors = errors; } }),
    });
  }

  get source(): string {
    return this.currentSource;
  }

  applyPatch(patch: string): PatchResult {
    const base = mergeStatements("", this.currentSource);
    const merged = mergeStatements(base, patch);
    if (merged === base) return { status: "unchanged" };
    const { root, result, errors } = evaluateProgram(merged, this.library.toSpec(), this.library.getFunctionImplementations());
    if (!root && !canRenderAfterQuery(result.rootExpression)) {
      // A dynamic root may depend on live edits that the defaults-only preview cannot see.
      if (!result.rootExpression || !this.runtime.render(merged, false).tree.root) {
        if (result.rootExpression) this.runtime.render(this.source, false);
        return { status: "rejected", errors };
      }
    }
    this.currentSource = merged;
    return { status: "applied" };
  }

  mount(onChange: () => void) {
    this.mounted = true;
    this.runtime.mount();
    this.unsubscribe = this.runtime.subscribe(onChange);
  }

  dispose() {
    this.mounted = false;
    this.unsubscribe?.();
    this.runtime.unmount();
  }

  render() {
    this.runtime.render(this.source, false);
    this.runtime.commit();
    const { tree: { root }, view } = this.runtime.render(this.source, false);
    this.runtime.commit();
    this.currentView = view;
    const display = root && prepareInteractions(root, view, this.validation);
    this.edits = display?.edits ?? new Map();
    const parsed = this.runtime.getParseResult();
    const tools = toolActivity(parsed, view);
    const waitingForRoot = !root && canRenderAfterQuery(parsed?.rootExpression) && tools.some(({ kind }) => kind === "Query");
    const errors = waitingForRoot
      ? this.errors.filter(({ source, code }) => source !== "runtime" || code !== "no-root")
      : this.errors;
    return {
      waitingForRoot,
      root: display?.root ?? null, actions: display?.actions, fields: display?.fields ?? [], fieldErrors: display?.fieldErrors,
      state: view.store.getSnapshot(), errors, tools,
    };
  }

  retryTool(id: string) {
    const view = this.currentView;
    if (!view) return;
    const retry = toolActivity(this.runtime.getParseResult(), view).find((tool) => tool.id === id && tool.status === "error");
    if (retry?.kind === "Query") view.queryManager.invalidate([id]);
    else if (retry?.kind === "Mutation") {
      return view.triggerAction("Retry", undefined, { steps: [{ type: ACTION_STEPS.Run, statementId: id, refType: "mutation" }] });
    }
  }

  edit(field: string, value: FieldValue) {
    this.edits.get(field)?.(value);
  }
}
