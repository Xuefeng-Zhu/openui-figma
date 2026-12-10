import {
  createParser, createStore, createStreamingParser, evaluate, evaluateRoot, mergeStatements,
  split, tokenize, type EvaluationContext, type OpenUIError, type ParseResult,
} from "@openuidev/lang-core";
import { defaultLibrary } from "./default-library";
import { pendingComponent } from "./renderer/view";

const schema = defaultLibrary.toJSONSchema();
const parse = createParser(schema, defaultLibrary.root);
const parseWithPending = createParser({
  ...schema,
  properties: { ...schema.properties, [pendingComponent]: { $ref: `#/$defs/${pendingComponent}` } },
  $defs: { ...schema.$defs, [pendingComponent]: { type: "object", properties: {} } },
}, defaultLibrary.root);

function evaluateSnapshot(result: ParseResult, errors?: OpenUIError[]) {
  const store = createStore();
  store.initialize(result.stateDeclarations, {});
  const queries = new Map(result.queryStatements.map((query) => [query.statementId, query]));
  const mutations = new Set(result.mutationStatements.map((mutation) => mutation.statementId));
  const resolving = new Set<string>();

  const ctx: EvaluationContext = {
    getState: (key) => store.get(key) ?? null,
    resolveRef: (id) => {
      if (mutations.has(id)) return { status: "idle", data: null, error: null };
      const ast = queries.get(id)?.defaultsAST;
      if (!ast || resolving.has(id)) return null;
      resolving.add(id);
      try {
        return evaluate(ast, ctx);
      } finally {
        resolving.delete(id);
      }
    },
    actions: schema.actions,
  };

  return evaluateRoot(result, { ctx, library: defaultLibrary, store, errors });
}

function snapshot(result: ParseResult) {
  const errors: OpenUIError[] = [];
  const root = evaluateSnapshot(result, errors);
  return { root, result, errors };
}

export function evaluateProgram(source: string) {
  return snapshot(parse.parse(source));
}

export function createProgramStream() {
  const parser = createStreamingParser(schema, defaultLibrary.root);
  let source = "";

  return {
    push(chunk: string) {
      source += chunk;
      const result = parser.push(chunk);
      const current = snapshot(result);
      if (!result.meta.unresolved.length) return current;

      // lang-core drops unresolved refs from arrays. Use a preview parse with private
      // component definitions so native child slots keep their positions and reference IDs.
      // The official parse and its diagnostics are preserved separately.
      const program = mergeStatements("", source);
      const defined = new Set(split(tokenize(program)).map((statement) => statement.id));
      const missing = [...new Set(result.meta.unresolved)].filter((id) =>
        /^[A-Za-z_]\w*$/.test(id) && !defined.has(id),
      );
      if (!missing.length) return current;
      const definitions = missing.map((id) => `${id} = ${pendingComponent}()`).join("\n");
      const preview = parseWithPending.parse(`${definitions}\n${program}`);
      return { ...current, root: evaluateSnapshot(preview) ?? current.root };
    },
    end() {
      return snapshot(parser.getResult(true));
    },
  };
}
