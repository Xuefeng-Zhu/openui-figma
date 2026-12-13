import { autoClose, mergeStatements, parseExpression, split, tokenize, walkAST } from "@openuidev/lang-core";

const [question, colon, newline] = tokenize("?:\n");
const opening = new Set(tokenize("([{").slice(0, 3).map(({ t }) => t));
const closing = new Set(tokenize(")]}").slice(0, 3).map(({ t }) => t));

// Keep the false branch in the same statement for both core splitters.
// Token offsets avoid touching colons or newlines inside string literals.
export function joinBranches(source: string): string {
  if (!source.includes("?") || !/:[ \t\r]*\n/.test(source)) return source;
  let depth = 0;
  let pending = 0;
  let continuation = false;
  let start = 0;
  let joined = "";
  for (const token of tokenize(source)) {
    if (continuation && token.t === newline.t && token.start !== undefined) {
      joined += source.slice(start, token.start) + " ";
      start = token.start + 1;
    } else {
      if (opening.has(token.t)) depth++;
      if (closing.has(token.t)) depth = Math.max(0, depth - 1);
      if (!depth && token.t === question.t) pending++;
      continuation = !depth && token.t === colon.t && pending > 0;
      if (continuation) pending--;
    }
  }
  return joined + source.slice(start);
}

// The runtime uses a streaming parser even at commit. Close a truncated
// redefinition so its preview guard no longer prefers the previous value.
export function committedSource(source: string): string {
  const joined = joinBranches(source);
  if (!autoClose(joined).wasIncomplete) return joined;
  const program = mergeStatements("", joined);
  const statements = split(tokenize(program));
  const last = statements[statements.length - 1];
  return last && statements.some((s) => s !== last && s.id === last.id)
    ? autoClose(program).text : joined;
}

export function mergeProgram(base: string, patch: string): string {
  // Defer core's single-root collection until all independent tools are known.
  const changes = joinBranches(patch);
  if (!mergeStatements("", changes)) return base;
  const source = mergeStatements(base, changes, "");
  const statements = split(tokenize(source));
  if (!statements.some(({ id }) => id === "root")) return source;
  const reachable = new Set(["root"]);
  const expressions = new Map<string, ReturnType<typeof parseExpression>>();
  for (const { id, tokens } of statements) {
    const ast = parseExpression(tokens);
    expressions.set(id, ast);
    if (id.startsWith("$") || (ast.k === "Comp" && (ast.name === "Query" || ast.name === "Mutation"))) {
      reachable.add(id);
    }
  }
  // Set iteration visits newly added references once, including cycles.
  for (const id of reachable) {
    const ast = expressions.get(id);
    if (ast) walkAST(ast, (node) => {
      if (node.k === "Ref" || node.k === "RuntimeRef") reachable.add(node.n);
    });
  }
  return statements.filter(({ id }) => reachable.has(id))
    .map(({ start, end }) => source.slice(start, end).replace(/\s+$/, "")).join("\n");
}
