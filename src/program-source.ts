import { autoClose, mergeStatements, parseExpression, split, tokenize, walkAST } from "@openuidev/lang-core";

const [question, colon, newline] = tokenize("?:\n");
const opening = new Set(tokenize("([{").slice(0, 3).map(({ t }) => t));
const closing = new Set(tokenize(")]}").slice(0, 3).map(({ t }) => t));

// Port of lang-core 1.3.0 fence extraction, which the package does not
// export. Core prepares a message by extracting fences before stripping
// comments, so prose outside a fence never affects quoting or nesting here.
const STATEMENT_START = /^\s*\$?[A-Za-z_]\w*\s*=(?!=)/;
const FENCE_LINE = /^[ \t]*```[ \t]*([\w.+-]*)[ \t]*(.*?)[ \t]*\r?$/;

function openerCode(tag: string, rest: string) {
  if (STATEMENT_START.test(rest)) return rest;
  if (tag && /^=(?!=)/.test(rest)) return tag + " " + rest;
  return null;
}

function scanCode(line: string, state: { open: boolean; depth: number }) {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state.open) {
      if (c === "\\") i++;
      else if (c === '"') state.open = false;
    } else if (c === '"') state.open = true;
    else if (c === "(" || c === "[" || c === "{") state.depth++;
    else if ((c === ")" || c === "]" || c === "}") && state.depth > 0) state.depth--;
  }
}

function startsProgram(block: string) {
  return STATEMENT_START.test(block.replace(/^(\s*(\/\/|#)[^\n]*\n)+/, ""));
}

export function extractProgram(input: string): string {
  if (!input.includes("```")) return input;
  const blocks: string[] = [];
  const outside: string[] = [];
  let body: string[] | null = null;
  let script = false;
  const scan = { open: false, depth: 0 };
  for (const line of input.split("\n")) {
    const fence = scan.open ? null : FENCE_LINE.exec(line);
    if (!fence) {
      if (script) continue;
      (body ?? outside).push(line);
      if (scan.open || scan.depth > 0 || body !== null || STATEMENT_START.test(line)) scanCode(line, scan);
      continue;
    }
    scan.depth = 0;
    const [, tag = "", rest = ""] = fence;
    if (body !== null) {
      if (!script) blocks.push(body.join("\n"));
      body = null;
      script = false;
      continue;
    }
    if (rest.includes("```")) continue;
    const code = openerCode(tag, rest);
    script = tag.toLowerCase() === "openui-js";
    body = code === null ? [] : [code];
  }
  if (body !== null && !script) blocks.push(body.join("\n"));
  if (blocks.some(startsProgram)) return blocks.join("\n");
  return outside.some((l) => STATEMENT_START.test(l)) || blocks.every((b) => b.trim() === "")
    ? outside.join("\n") : blocks.join("\n");
}

// Remove comments before joining lines or appending closing delimiters.
// Neither operation is safe on raw text ending in a line comment.
function withoutComments(source: string) {
  if (!source.includes("#") && !source.includes("//")) return source;
  let quote = "";
  let start = 0;
  let clean = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" || (c === "/" && source[i + 1] === "/")) {
      clean += source.slice(start, i);
      start = source.indexOf("\n", i);
      if (start < 0) return clean;
      i = start;
    }
  }
  return clean + source.slice(start);
}

// Keep the false branch in the same statement for both core splitters.
// Token offsets avoid touching colons or newlines inside string literals.
export function joinBranches(source: string): string {
  source = withoutComments(extractProgram(source.trim()));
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
  const changes = committedSource(patch);
  if (!mergeStatements("", changes)) return base;
  // Core returns every statement verbatim on an empty base. Apply the same
  // last-definition and deletion rules even after deleting the sole root.
  let source = mergeStatements(base, changes, "");
  if (!base) {
    const definitions = new Map<string, string>();
    for (const { id, tokens, start, end } of split(tokenize(source))) {
      if (parseExpression(tokens).k === "Null") definitions.delete(id);
      else definitions.set(id, source.slice(start, end).replace(/\s+$/, ""));
    }
    source = Array.from(definitions.values()).join("\n");
  }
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

const [openParen, nullLiteral, closeParen] = tokenize("(null)");

export function explicitlyDeletes(patch: string, entry: string): boolean {
  const statement = split(tokenize(mergeStatements("", committedSource(patch)))).reverse().find(({ id }) => id === entry);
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
