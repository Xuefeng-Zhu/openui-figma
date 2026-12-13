import type { ASTNode, ParseResult } from "@openuidev/lang-core";

type Entry = Pick<ParseResult, "root" | "rootExpression">;

// Normalize materialized expressions before core evaluation. Keep the parser's
// cached nodes immutable and share unchanged branches with the original entry.
export function normalizeEntry(result: ParseResult, components: object): Entry {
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
    if (node.k === "Arr" && Array.isArray(node.els) && node.els.some((item) => item?.k === "Ph")) {
      return { ...node, els: visit(node.els.filter((item) => item?.k !== "Ph"), scope) };
    }
    if ((node.k === "Member" || node.k === "Index") && node.obj?.k === "Comp" &&
        Object.prototype.hasOwnProperty.call(components, node.obj.name)) return { k: "Null" };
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
  const root = visit(result.root, scope) as Entry["root"];
  const rootExpression = visit(result.rootExpression, scope) as Entry["rootExpression"];
  return root === result.root && rootExpression === result.rootExpression ? result : { root, rootExpression };
}
