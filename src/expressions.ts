import { evaluate, mergeStatements, parseExpression, split, tokenize, type ASTNode, type ParseResult } from "@openuidev/lang-core";

type Step = { field?: string };
type Path = readonly Step[];

// Reads that already went through opaque(). Their receivers contain the
// binder guard, which must not be guarded again.
const guards = new WeakSet<object>();
const mark = <T extends object>(node: T) => (guards.add(node), node);

// Core substitutes a loop item as an object literal before evaluation, so a
// binder can only be masked when the loop runs. Component items carry the
// element marker and a type name.
function guarded(read: ASTNode): ASTNode {
  const field = (name: string): ASTNode => mark({ k: "Member", obj: read, field: name } as ASTNode);
  return {
    k: "Ternary",
    cond: {
      k: "BinOp", op: "&&",
      left: { k: "BinOp", op: "==", left: field("type"), right: { k: "Str", v: "element" } },
      right: { k: "BinOp", op: "!=", left: field("typeName"), right: { k: "Null" } },
    },
    then: { k: "Null" },
    else: read,
  } as ASTNode;
}

function rootedAt(node: ASTNode, binders: ReadonlyMap<string, string>): boolean {
  while (node.k === "Member" || node.k === "Index") node = node.obj;
  return node.k === "Ref" && binders.has(node.n);
}

// Arrays apply a member read to each item, except for length. An index read
// selects one item, so the items see only the remaining steps.
function itemPath(path: Path): Path | undefined {
  if (!path.length || path[0].field === "length") return undefined;
  return path[0].field === undefined ? path.slice(1) : path;
}

// Null every component value that a read along `path` would look inside.
// Values that are only selected, not read, keep their component.
function opaque(node: ASTNode, components: object, binders: ReadonlyMap<string, string>, path: Path): ASTNode {
  if (!path.length) return node;
  const self = (child: ASTNode, next: Path) => opaque(child, components, binders, next);
  switch (node.k) {
    case "Comp": {
      if (Object.prototype.hasOwnProperty.call(components, node.name)) return { k: "Null" };
      const items = itemPath(path);
      if (!items) return node;
      if (node.name === "Each" && node.args.length >= 3) {
        const binder = node.args[1];
        const name = binder.k === "Str" ? binder.v : binder.k === "Ref" ? binder.n : undefined;
        const inner = name ? new Map(binders).set(name, name) : binders;
        const body = opaque(node.args[2], components, inner, items);
        return body === node.args[2] ? node : { ...node, args: [node.args[0], node.args[1], body, ...node.args.slice(3)] };
      }
      // First and Last select an item. Filter and Sort keep an array.
      const selects = node.name === "First" || node.name === "Last";
      if (!selects && node.name !== "Filter" && node.name !== "Sort") return node;
      const next = selects ? [{}, ...path] : path;
      const [array, ...rest] = node.args;
      const masked = array && self(array, next);
      const mapped = node.mappedProps?.array;
      const maskedMapped = mapped && self(mapped, next);
      if (masked === array && maskedMapped === mapped) return node;
      return {
        ...node,
        args: [masked, ...rest],
        ...node.mappedProps ? { mappedProps: { ...node.mappedProps, array: maskedMapped } } : {},
      } as ASTNode;
    }
    case "Ref":
      return binders.has(node.n) ? guarded(node) : node;
    case "Arr": {
      const items = itemPath(path);
      if (!items) return node;
      const els = node.els.map(item => self(item, items));
      return els.some((item, i) => item !== node.els[i]) ? { ...node, els } : node;
    }
    case "Obj": {
      const [{ field }, ...rest] = path;
      const entries = node.entries.map(([key, value]) =>
        [key, field === undefined || field === key ? self(value, rest) : value] as [string, ASTNode]);
      return entries.some(([, value], i) => value !== node.entries[i][1]) ? { ...node, entries } : node;
    }
    case "Member":
    case "Index": {
      const step = node.k === "Member" ? { field: node.field } : {};
      const obj = self(node.obj, [step, ...path]);
      const read = obj === node.obj ? node : { ...node, obj };
      return rootedAt(node, binders) ? guarded(mark(read)) : read;
    }
    case "Ternary": {
      const yes = self(node.then, path);
      const no = self(node.else, path);
      return yes === node.then && no === node.else ? node : { ...node, then: yes, else: no };
    }
    default: return node;
  }
}

// Normalize materialized expressions before core evaluation. Keep the parser's
// cached nodes immutable and share unchanged branches with the original entry.
function normalizer(components: object, definitions?: ReadonlyMap<string, ASTNode>) {
  type Scope = ReadonlyMap<string, string>;
  const memo = new WeakMap<object, unknown>();
  function visit(value: unknown, scope: Scope): unknown {
    if (!value || typeof value !== "object") return value;
    if (!scope.size && memo.has(value)) return memo.get(value);
    const next = transform(value, scope);
    if (!scope.size) memo.set(value, next);
    return next;
  }

  function transform(value: object, scope: Scope): unknown {
    if (Array.isArray(value)) {
      const items = value.map((item) => visit(item, scope));
      return items.some((item, i) => item !== value[i]) ? items : value;
    }
    const node = value as ASTNode;
    if (node.k === "Ref" && definitions && !scope.has(node.n) && !definitions.has(node.n)) {
      return { k: "Ph", n: node.n };
    }
    if (node.k === "Arr" && Array.isArray(node.els) && node.els.length) {
      const items = visit(node.els, scope) as ASTNode[];
      const els = items.filter(item => item?.k !== "Ph");
      return items === node.els && els.length === items.length ? node : { ...node, els };
    }
    if ((node.k === "Member" || node.k === "Index") && node.obj && !guards.has(node)) {
      const obj = opaque(node.obj, components, scope, [node.k === "Member" ? { field: node.field } : {}]);
      if (obj !== node.obj) return visit(mark({ ...node, obj }), scope);
    }
    if (node.k === "Ref") {
      const local = scope.get(node.n);
      return local && local !== node.n ? { ...node, n: local } : node;
    }
    if (node.k === "Comp" && node.name === "Each" && Array.isArray(node.args) && node.args.length >= 3) {
      const [input, binder, body] = node.args;
      const name = binder?.k === "Str" ? binder.v : binder?.k === "Ref" ? binder.n : undefined;
      if (name) {
        // Core substitutes through nested templates. Give shadowing binders
        // a private name that cannot be written as a source identifier.
        const local = scope.has(name) ? scope.get(name) + ":" : name;
        const nested = new Map(scope).set(name, local);
        const array = visit(input, scope);
        const template = visit(body, nested);
        if (local === name && array === input && template === body) return node;
        return { ...node, args: [array, { k: "Str", v: local }, template] };
      }
    }
    let copy: Record<string, unknown> | undefined;
    for (const [key, child] of Object.entries(value)) {
      const next = visit(child, scope);
      if (next !== child) {
        copy ??= { ...value };
        copy[key] = next;
      }
    }
    return copy ?? value;
  }

  const scope = new Map<string, string>();
  return <T>(value: T) => visit(value, scope) as T;
}

export function normalizeProgram(result: ParseResult, components: object, source: string): ParseResult {
  const normalize = normalizer(components);
  return {
    ...result,
    root: normalize(result.root),
    rootExpression: normalize(result.rootExpression),
    queryStatements: normalize(result.queryStatements),
    mutationStatements: normalize(result.mutationStatements),
    stateDeclarations: computedDefaults(result.stateDeclarations, source, components),
  };
}

// Core has already evaluated declaration expressions by the time it returns a
// ParseResult. Revisit computed defaults only when normalization changes them.
function computedDefaults(defaults: ParseResult["stateDeclarations"], source: string, components: object) {
  if (!Object.keys(defaults).length || !source.includes("@")) return defaults;
  const statements = split(tokenize(source.includes("```") ? mergeStatements("", source) : source));
  const definitions = new Map(statements.map(({ id, tokens }) => [id, parseExpression(tokens)] as const));
  const normalize = normalizer(components, definitions);
  const values = { ...defaults };
  const resolving = new Set<string>();
  const context = {
    getState: (name: string) => values[name] ?? null,
    resolveRef(name: string): unknown {
      const ast = definitions.get(name);
      if (!ast || resolving.has(name)) return null;
      resolving.add(name);
      try { return evaluate(normalize(ast), context); }
      finally { resolving.delete(name); }
    },
  };
  for (const [id, ast] of definitions) {
    if (!id.startsWith("$") || !Object.prototype.hasOwnProperty.call(defaults, id)) continue;
    const normalized = normalize(ast);
    if (normalized !== ast) values[id] = evaluate(normalized, context);
  }
  return values;
}
