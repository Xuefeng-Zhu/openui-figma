import type { ParseResult } from "@openuidev/lang-core";
import type { RendererView, ToolProviderInput } from "@openuidev/lang-core/runtime";
import type { ToolActivity } from "./protocol";
import { deferredProvider } from "./tool-provider";

export function toolActivity(result: ParseResult | null, view: RendererView): ToolActivity[] {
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

// One per mounted program. The runtime owns the query cache and timers.
export class ProgramTools {
  private paused?: { wait: Promise<void>; resume: () => void };
  private readonly lastResults = new Map<string, unknown>();
  private view?: RendererView;
  private queries: ParseResult["queryStatements"] = [];

  provider(provider: NonNullable<ToolProviderInput>) {
    return this.paused ? deferredProvider(provider, (name, args) => this.waitForQuery(name, args)) : provider;
  }

  dispose() {
    this.view = undefined;
    this.paused?.resume();
    this.paused = undefined;
  }

  configureContext({ evaluationContext, store, queryManager }: RendererView) {
    // Only field records are wrapped. A $variable can be an arbitrary object.
    const read = evaluationContext.getState;
    evaluationContext.getState = (key) => key.startsWith("$") ? store.get(key) : read(key);
    // Core keeps only the immediately preceding key, which may itself be
    // loading. Retain the last settled value across consecutive key changes.
    const resolve = evaluationContext.resolveRef;
    evaluationContext.resolveRef = (id) => {
      const snapshot = queryManager.getSnapshot();
      if (this.lastResults.has(id) && (snapshot.__openui_refetching.includes(id) ||
          snapshot.__openui_errors.some(error => error.statementId === id && error.source === "query"))) {
        return this.lastResults.get(id);
      }
      return resolve(id);
    };
  }

  rememberResults(view: RendererView, result: ParseResult | null) {
    const snapshot = view.queryManager.getSnapshot();
    for (const id of this.lastResults.keys()) {
      if (!view.queryManager.getCall?.(id)) this.lastResults.delete(id);
    }
    for (const { statementId: id } of result?.queryStatements ?? []) {
      if (!view.queryManager.isLoading(id) && !snapshot.__openui_errors.some(error => error.statementId === id)) {
        this.lastResults.set(id, view.queryManager.getResult(id));
      }
    }
  }

  private async waitForQuery(name: string, args: Record<string, unknown>) {
    const active = () => this.queries.some(({ statementId }) => {
      const call = this.view?.queryManager.getCall?.(statementId);
      return call?.toolName === name && JSON.stringify(call.args ?? {}) === JSON.stringify(args);
    });
    // An already running action plan may proceed to another mutation.
    const read = active();
    while (this.paused) await this.paused.wait;
    return !!this.view && (!read || active());
  }

  setEnabled(enabled: boolean, view: RendererView | undefined, result: ParseResult | null) {
    if (enabled) {
      this.paused?.resume();
      this.paused = undefined;
    } else if (!this.paused) {
      let resume!: () => void;
      const wait = new Promise<void>(resolve => { resume = resolve; });
      this.paused = { wait, resume };
    }
    this.view = view;
    this.queries = result?.queryStatements ?? [];
    const queries = this.queries;
    if (!view || !queries.some((query) => query.refreshAST)) return;
    // Changing only the interval preserves the manager, cache and pending reads.
    view.queryManager.evaluateStatements(
      enabled ? queries : queries.map((query) => ({ ...query, refreshAST: null })),
      view.evaluationContext,
    );
  }
}
