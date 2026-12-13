import {
  createParser, createStore, createStreamingParser, enrichErrors, evaluate, evaluateRoot,
  type EvaluationContext, type OpenUIError, type ParseResult,
} from "@openuidev/lang-core";
import { normalizeProgram } from "./expressions";
import { joinBranches } from "./program-source";
import { defaultLibrarySpec } from "./default-library";
import { libraryFromDescription, type FunctionImplementations, type LibraryDescription } from "./library";

const defaultLibrary = libraryFromDescription(defaultLibrarySpec, false);
type PreviewLibrary = typeof defaultLibrary;

const schema = defaultLibrary.toJSONSchema();
const parse = createParser(schema, defaultLibrary.root);
function evaluateSnapshot(result: ParseResult, library: PreviewLibrary, errors?: OpenUIError[]) {
  const store = createStore();
  store.initialize(result.stateDeclarations, {});
  const queries = new Map(result.queryStatements.map((query) => [query.statementId, query]));
  const mutations = new Set(result.mutationStatements.map((mutation) => mutation.statementId));
  const resolving = new Set<string>();
  const schema = library.toJSONSchema();
  const functions: NonNullable<EvaluationContext["functions"]> = {};
  for (const [name, { fn }] of Object.entries(library.functions ?? {})) {
    const definition = schema.functions?.[name];
    if (definition) functions[name] = { ...definition, fn };
  }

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
    functions,
  };

  return evaluateRoot(result, { ctx, library, store, errors });
}

function snapshot(parsed: ParseResult, library: PreviewLibrary, source: string, streaming = false) {
  const result = normalizeProgram(parsed, library.components, source);
  // Lang Core reports enum failures as type mismatches, including for a closed statement in a live stream.
  // An unresolved reference is materialized as null until its statement arrives.
  const diagnostics = streaming
    ? result.meta.errors.filter(({ code, message }) => code !== "no-root" &&
      !(code === "null-required" && result.meta.unresolved.length) &&
      !(code === "type-mismatch" && message.includes('" expects one of [')))
    : result.meta.errors;
  const errors = enrichErrors(diagnostics, library.toJSONSchema(), Object.keys(library.components));
  const root = evaluateSnapshot(result, library, streaming ? undefined : errors);
  return { root, result, errors };
}

export function evaluateProgram(source: string, spec?: LibraryDescription, functions?: FunctionImplementations) {
  const library = spec ? libraryFromDescription(spec, false, functions) : defaultLibrary;
  const parser = spec ? createParser(library.toJSONSchema(), library.root) : parse;
  const program = joinBranches(source);
  return snapshot(parser.parse(program), library, program);
}

export function createProgramStream(spec?: LibraryDescription, functions?: FunctionImplementations) {
  const library = spec ? libraryFromDescription(spec, false, functions) : defaultLibrary;
  const parser = createStreamingParser(library.toJSONSchema(), library.root);
  let source = "";
  return {
    push(chunk: string) {
      source += chunk;
      const program = joinBranches(source);
      return snapshot(parser.set(program), library, program, true);
    },
    end() {
      const program = joinBranches(source);
      return snapshot(createParser(library.toJSONSchema(), library.root).parse(program), library, program);
    },
  };
}
