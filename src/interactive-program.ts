import { ACTION_STEPS, evaluateRoot, mergeStatements, parseMessage, walkAST, type ActionEvent, type OpenUIError, type ParseResult } from "@openuidev/lang-core";
import { createRendererRuntime, type RendererView } from "@openuidev/lang-core/runtime";
import type { TableDraft } from "./editable-table";
import { normalizeProgram } from "./expressions";
import { FigmaLibrary } from "./figma-library";
import { committedSource, explicitlyDeletes, mergeProgram } from "./program-source";
import { prepareInteractions } from "./interactions";
import { evaluateProgram } from "./language";
import { ProgramTools, toolActivity } from "./program-tools";
import type { FieldValue } from "./protocol";

type PatchResult =
  | { status: "unchanged" }
  | { status: "applied"; view: ReturnType<InteractiveProgram["render"]> }
  | { status: "rejected"; errors: OpenUIError[] };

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
  private parsed?: ParseResult;
  private corrected?: { tree: object; root: ParseResult["root"]; errors: OpenUIError[] };
  private readonly tools = new ProgramTools();
  private currentView?: RendererView;
  private mounted = false;
  private unsubscribe?: () => void;
  private errors: OpenUIError[] = [];
  private showFieldErrors = new Set<string>();
  private payload?: ReturnType<typeof prepareInteractions>["payload"];
  private edits: ReturnType<typeof prepareInteractions>["edits"] = new Map();
  private readonly dismissals = new Map<string, { timer: ReturnType<typeof setTimeout>; dismiss: () => void }>();
  private tableDrafts = new Map<string, TableDraft>();

  constructor(
    readonly id: number, private currentSource: string, onAction: (event: ActionEvent, source: string) => void,
    private readonly library = new FigmaLibrary(),
  ) {
    this.currentSource = parseMessage(currentSource).content;
    this.program = committedSource(this.currentSource);
    this.runtime = createRendererRuntime({
      library: library.toRuntimeLibrary(),
      toolProvider: () => this.tools.provider(library.getToolProvider()),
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
    const changes = parseMessage(patch).content;
    const merged = mergeProgram(base, changes);
    if (merged === base) return { status: "unchanged" };
    const { root, result, errors } = evaluateProgram(merged, this.library.toSpec(), this.library.getFunctionImplementations());
    // The merger also interprets some malformed expressions as null. Require an explicit deletion
    // before accepting an empty view in place of the committed entry.
    const missingEntry = !merged || (errors.length === 1 && errors[0].code === "no-root" && !errors[0].statementId);
    const entry = this.runtime.getParseResult()?.root?.statementId ?? "root";
    const deleted = missingEntry && explicitlyDeletes(changes, entry);
    const live = this.currentView!;
    // Paint against a read-through view. Committing even once before native
    // writes succeed would persist new keys and start tools for a failed edit.
    const get = (key: string) => live.store.get(key) === undefined ? result.stateDeclarations[key] : live.store.get(key);
    const staged: RendererView = {
      ...live,
      store: { ...live.store, get },
      evaluationContext: { ...live.evaluationContext, getState: get },
    };
    const candidate = evaluateRoot(result, {
      ctx: staged.evaluationContext, library: this.library.toRuntimeLibrary(), store: staged.store,
    });
    const waitingForRoot = !candidate && canRenderAfterQuery(result.rootExpression);
    if (!candidate && !root && !deleted && !waitingForRoot) return { status: "rejected", errors };

    const shown = new Set(this.showFieldErrors);
    const drafts = new Map<string, TableDraft>();
    for (const [id, draft] of this.tableDrafts) drafts.set(id, { ...draft, changes: new Map(draft.changes) });
    const display = candidate && prepareInteractions(candidate, staged, shown, drafts);
    const tools = toolActivity(result, live);
    for (const { statementId: id } of result.queryStatements) {
      if (!live.queryManager.getCall?.(id)) tools.push({ id, kind: "Query", status: "loading" });
    }
    const frame = {
      waitingForRoot, tools, errors: [] as OpenUIError[], state: live.store.getSnapshot(),
      root: display?.root ?? null, actions: display?.actions, fields: display?.fields ?? [],
      fieldErrors: display?.fieldErrors, tables: display?.tables,
    };
    await paint(frame);
    this.showFieldErrors = shown;
    this.tableDrafts = drafts;
    this.currentSource = merged;
    this.program = committedSource(merged);
    const committed = this.render();
    committed.errors = [...committed.errors, ...frame.errors];
    return { status: "applied", view: committed };
  }

  mount(onChange: () => void) {
    this.mounted = true;
    this.runtime.mount();
    this.unsubscribe = this.runtime.subscribe(onChange);
  }

  dispose() {
    this.mounted = false;
    this.tools.dispose();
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

  render() {
    const program = this.program;
    const initial = this.runtime.render(program, false);
    const { view } = initial;
    if (view.evaluationContext !== this.currentView?.evaluationContext) this.tools.configureContext(view);
    this.currentView = view;
    const parsed = this.runtime.getParseResult();
    const library = this.library.toRuntimeLibrary();
    let changed = false;
    if (parsed && parsed !== this.parsed) {
      const normalized = normalizeProgram(parsed, library.components, program);
      // Core has already evaluated this first tree. Subsequent evaluations,
      // Run and Reset all read the same frame, including its declarations.
      changed = normalized.root !== parsed.root || normalized.rootExpression !== parsed.rootExpression;
      Object.assign(parsed, normalized);
      this.parsed = parsed;
      this.corrected = undefined;
    }
    const { store, queryManager } = view;
    const before = store.getSnapshot();
    const queries = queryManager.getSnapshot();
    this.runtime.commit();
    // Re-evaluate only when initialization changed the inputs of this frame.
    let { tree } = initial;
    if (before !== store.getSnapshot() || queries !== queryManager.getSnapshot()) {
      tree = this.runtime.render(program, false).tree;
      this.runtime.commit();
    }
    this.tools.rememberResults(view, parsed);
    if (this.corrected?.tree !== tree) this.corrected = undefined;
    if (parsed && changed && tree === initial.tree) {
      const errors: OpenUIError[] = [];
      const root = evaluateRoot(parsed, { ctx: view.evaluationContext, library, store, errors });
      this.corrected = { tree, root, errors };
    }
    const root = this.corrected ? this.corrected.root : tree.root;
    const diagnostics = this.corrected
      ? [...this.errors.filter(error => error.source !== "runtime"), ...this.corrected.errors]
      : this.errors;
    const display = root && prepareInteractions(root, view, this.showFieldErrors, this.tableDrafts);
    this.updateDismissals(display ? display.dismissals : undefined);
    this.payload = display?.payload;
    this.edits = display?.edits ?? new Map();
    const tools = toolActivity(parsed, view);
    const waitingForRoot = !root && canRenderAfterQuery(parsed?.rootExpression) && tools.some(({ kind }) => kind === "Query");
    const errors = waitingForRoot
      ? diagnostics.filter(({ source, code }) => source !== "runtime" || code !== "no-root")
      : diagnostics;
    return {
      waitingForRoot,
      root: display?.root ?? null, actions: display?.actions, fields: display?.fields ?? [], fieldErrors: display?.fieldErrors,
      tables: display?.tables, state: view.store.getSnapshot(), errors, tools,
    };
  }

  setToolsEnabled(enabled: boolean) {
    this.tools.setEnabled(enabled, this.currentView, this.runtime.getParseResult());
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
