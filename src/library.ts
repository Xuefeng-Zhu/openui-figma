import { createLibrary, defineAction, defineComponent, defineFunction, markReactive, type LibraryJSONSchema } from "@openuidev/lang-core";
import { any, object } from "zod/v4";

export interface LibraryDescription {
  root?: string;
  schema: LibraryJSONSchema;
  components: Record<string, { signature: string; description: string; reactiveProps?: readonly string[] }>;
}

export type FunctionImplementation = (params: Record<string, unknown>) => unknown;
export type FunctionImplementations = ReadonlyMap<string, FunctionImplementation>;

function parameters(properties: Record<string, unknown> = {}) {
  const shape: Record<string, ReturnType<typeof any>> = {};
  for (const key of Object.keys(properties)) shape[key] = any();
  return object(shape);
}

export function libraryFromDescription(
  { root, schema, components }: LibraryDescription,
  bindings = true,
  implementations?: FunctionImplementations,
) {
  const functions = [];
  for (const [name, fn] of implementations ?? []) {
    const definition = schema.functions?.[name];
    if (definition) functions.push(defineFunction({
      name, fn, description: definition.description ?? "", params: parameters(definition.params.properties),
    }));
  }
  const nativeLibrary = createLibrary({
    root,
    components: Object.entries(components).map(([name, { signature, description, reactiveProps }]) => {
      const bindable = new Set(bindings ? reactiveProps : undefined);
      if (bindings && reactiveProps === undefined) {
        // Older custom registrations declared bindings in their signature.
        const bindingPattern = /(\w+)\??: \$binding</g;
        for (let match = bindingPattern.exec(signature); match; match = bindingPattern.exec(signature)) {
          bindable.add(match[1]);
        }
      }
      const properties = schema.$defs?.[name]?.properties ?? {};
      const shape: Record<string, ReturnType<typeof any>> = {};
      for (const key of Object.keys(properties)) {
        const prop = any();
        if (bindable.has(key)) markReactive(prop);
        shape[key] = prop;
      }
      return defineComponent({ name, description, props: object(shape), component: null });
    }),
    actions: Object.entries(schema.actions ?? {}).map(([name, { description, params }]) =>
      defineAction({ name, description: description ?? "", params: parameters(params.properties) })),
    functions,
  });
  return { ...nativeLibrary, toJSONSchema: () => schema };
}
