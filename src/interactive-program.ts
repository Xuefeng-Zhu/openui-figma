import { ACTION_STEPS, evaluateRoot, mergeStatements, split, tokenize, walkAST, type ActionEvent, type OpenUIError, type ParseResult } from "@openuidev/lang-core";
import { createRendererRuntime, type RendererView } from "@openuidev/lang-core/runtime";
import type { TableDraft } from "./editable-table";
import { normalizeEntry } from "./expressions";
import { FigmaLibrary } from "./figma-library";
import { committedSource, joinBranches, mergeProgram } from "./program-source";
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

const [openParen, nullLiteral, closeParen] = tokenize("(null)");

function explicitlyDeletes(patch: string, entry: string): boolean {
  const statement = split(tokenize(mergeStatements("", joinBranches(patch)))).reverse().find(({ id }) => id === entry);
  if (!statement) return false;
  const { tokens } = statement;
  let first = 0;
  let last = tokens.length - 1;
  while (first < last && tokens[first].t === openParen.t && tokens[last].t === closeParen.t) {
    first++;
    last--;
  }
  return first === last && tokens[first]?.t === nullLiteral.t;
}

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
  private program: string;
  private entry?: { parsed: ParseResult; normalized: ReturnType<typeof normalizeEntry> };
  private currentView?: RendererView;
  private mounted = false;
  private unsubscribe?: () => void;
  private errors: OpenUIError[] = [];
  private readonly showFieldErrors = new Set<string>();
  private payload?: ReturnType<typeof prepareInteractions>["payload"];
  private edits: ReturnType<typeof prepareInteractions>["edits"] = new Map();
  private readonly dismissals = new Map<string, { timer: ReturnType<typeof setTimeout>; dismiss: () => void }>();
  private readonly tableDrafts = new Map<string, TableDraft>();

  constructor(
    readonly id: number, private currentSource: string, onAction: (event: ActionEvent, source: string) => void,
    private readonly library = new FigmaLibrary(),
  ) {
    this.program = committedSource(currentSource);
    this.runtime = createRendererRuntime({
      library: library.toRuntimeLibrary(),
      toolProvider: () => library.getToolProvider(),
      callbacks: () => ({
        onAction: (event) => {
          if (this.mounted && this.payload) onAction({ ...event, formState: this.payload(event.formName) }, this.source);
        },
        onError: (errors) => { this.errors = errors; },
      }),
    });
  }

  get source(): string {
    return this.currentSource;
  }

  async applyPatch(patch: string, paint: (view: ReturnType<InteractiveProgram["render"]>) => Promise<void>): Promise<PatchResult> {
    const base = mergeStatements("", this.program);
    const merged = mergeProgram(base, patch);
    if (merged === base) return { status: "unchanged" };
    const { root, result, errors } = evaluateProgram(merged, this.library.toSpec(), this.library.getFunctionImplementations());
    // The merger also interprets some malformed expressions as null. Require an explicit deletion
    // before accepting an empty view in place of the committed entry.
    const missingEntry = !merged || (errors.length === 1 && errors[0].code === "no-root" && !errors[0].statementId);
    const entry = this.runtime.getParseResult()?.root?.statementId ?? "root";
    const deleted = missingEntry && explicitlyDeletes(patch, entry);
    if (!root && !deleted && !canRenderAfterQuery(result.rootExpression)) {
      // A dynamic root may depend on live edits that the defaults-only preview cannot see.
      if (!result.rootExpression || !this.runtime.render(merged, false).tree.root) {
        if (result.rootExpression) this.runtime.render(this.program, false);
        return { status: "rejected", errors };
      }
    }
    try {
      await paint(this.render(merged));
    } catch (error) {
      this.render();
      throw error;
    }
    this.currentSource = merged;
    this.program = committedSource(merged);
    return { status: "applied" };
  }

  mount(onChange: () => void) {
    this.mounted = true;
    this.runtime.mount();
    this.unsubscribe = this.runtime.subscribe(onChange);
  }

  dispose() {
    this.mounted = false;
    this.updateDismissals();
    this.unsubscribe?.();
    this.runtime.unmount();
  }

  private updateDismissals(next: ReadonlyMap<string, () => void> = new Map()) {
    for (const [id, entry] of this.dismissals) {
      if (!next.has(id)) {
        clearTimeout(entry.timer);
        this.dismissals.delete(id);
      }
    }
    for (const [id, dismiss] of next) {
      const entry = this.dismissals.get(id);
      if (entry) {
        entry.dismiss = dismiss;
        continue;
      }
      const timer = setTimeout(() => {
        const active = this.dismissals.get(id);
        this.dismissals.delete(id);
        active?.dismiss();
      }, 3000);
      this.dismissals.set(id, { timer, dismiss });
    }
  }

  render(source = this.source) {
    const program = source === this.source ? this.program : committedSource(source);
    const { view: initial } = this.runtime.render(program, false);
    // Only field records are wrapped. A $variable can be an arbitrary object.
    const { store, evaluationContext } = initial;
    if (evaluationContext !== this.currentView?.evaluationContext) {
      const read = evaluationContext.getState;
      evaluationContext.getState = (key) => key.startsWith("$") ? store.get(key) : read(key);
    }
    this.runtime.commit();
    const { tree, view } = this.runtime.render(program, false);
    this.runtime.commit();
    this.currentView = view;
    const parsed = this.runtime.getParseResult();
    const library = this.library.toRuntimeLibrary();
    if (parsed && parsed !== this.entry?.parsed) {
      this.entry = { parsed, normalized: normalizeEntry(parsed, library.components) };
    }
    const root = parsed && this.entry && this.entry.normalized !== parsed
      ? evaluateRoot(this.entry.normalized, { ctx: view.evaluationContext, library, store })
      : tree.root;
    const display = root && prepareInteractions(root, view, this.showFieldErrors, this.tableDrafts);
    this.updateDismissals(display ? display.dismissals : undefined);
    this.payload = display?.payload;
    this.edits = display?.edits ?? new Map();
    const tools = toolActivity(parsed, view);
    const waitingForRoot = !root && canRenderAfterQuery(parsed?.rootExpression) && tools.some(({ kind }) => kind === "Query");
    const errors = waitingForRoot
      ? this.errors.filter(({ source, code }) => source !== "runtime" || code !== "no-root")
      : this.errors;
    return {
      waitingForRoot,
      root: display?.root ?? null, actions: display?.actions, fields: display?.fields ?? [], fieldErrors: display?.fieldErrors,
      tables: display?.tables, state: view.store.getSnapshot(), errors, tools,
    };
  }

  setPolling(enabled: boolean) {
    const view = this.currentView;
    const queries = this.runtime.getParseResult()?.queryStatements;
    if (!view || !queries?.some((query) => query.refreshAST)) return;
    // Changing only the interval preserves the manager, cache and pending reads.
    view.queryManager.evaluateStatements(
      enabled ? queries : queries.map((query) => ({ ...query, refreshAST: null })),
      view.evaluationContext,
    );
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
