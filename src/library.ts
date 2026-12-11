import { createLibrary, defineAction, defineComponent, markReactive, type LibraryJSONSchema } from "@openuidev/lang-core";
import { any, object } from "zod/v4";

export interface LibraryDescription {
  root?: string;
  schema: LibraryJSONSchema;
  components: Record<string, { signature: string; description: string }>;
}

export function libraryFromDescription({ root, schema, components }: LibraryDescription, bindings = true) {
  const nativeLibrary = createLibrary({
    root,
    components: Object.entries(components).map(([name, { signature, description }]) => {
      const bindable = new Set<string>();
      const bindingPattern = /(\w+)\??: \$binding</g;
      for (let match = bindingPattern.exec(signature); match; match = bindingPattern.exec(signature)) {
        bindable.add(match[1]);
      }
      const properties = schema.$defs?.[name]?.properties ?? {};
      const shape: Record<string, ReturnType<typeof any>> = {};
      for (const key of Object.keys(properties)) {
        const prop = any();
        if (bindings && bindable.has(key)) markReactive(prop);
        shape[key] = prop;
      }
      return defineComponent({ name, description, props: object(shape), component: null });
    }),
    actions: Object.entries(schema.actions ?? {}).map(([name, { description, params }]) => {
      const shape: Record<string, ReturnType<typeof any>> = {};
      for (const key of Object.keys(params.properties ?? {})) shape[key] = any();
      return defineAction({ name, description: description ?? "", params: object(shape) });
    }),
  });
  return { ...nativeLibrary, toJSONSchema: () => schema };
}
