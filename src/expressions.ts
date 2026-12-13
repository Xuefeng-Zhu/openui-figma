import { evaluate, mergeStatements, parseExpression, split, tokenize, type ASTNode, type ParseResult } from "@openuidev/lang-core";

// Only mask component values along the path being read. In particular, keep
// array slots for plucks and do not alter a conditional's test.
function opaque(node: ASTNode, components: object): ASTNode {
  switch (node.k) {
    case "Comp":
      return Object.prototype.hasOwnProperty.call(components, node.name) ? { k: "Null" } : node;
    case "Arr": {
      const els = node.els.map(item => opaque(item, components));
      return els.some((item, i) => item !== node.els[i]) ? { ...node, els } : node;
    }
    case "Index": {
      const obj = opaque(node.obj, components);
      return obj === node.obj ? node : { ...node, obj };
    }
    case "Ternary": {
      const yes = opaque(node.then, components);
      const no = opaque(node.else, components);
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
    if ((node.k === "Member" || node.k === "Index") && node.obj) {
      const obj = opaque(node.obj, components);
      if (obj !== node.obj) return visit({ ...node, obj }, scope);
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
