import { ACTION_STEPS, type LibraryJSONSchema, type LibrarySpec } from "@openuidev/lang-core";
import { defaultLibrarySpec } from "./default-library";
import { libraryFromDescription, type LibraryDescription } from "./library";
import type { ComponentBuilder } from "./renderer/components";

export type FigmaLibrarySpec = LibrarySpec & LibraryDescription;

export interface FigmaComponent {
  signature: string;
  description: string;
  schema: NonNullable<LibraryJSONSchema["$defs"]>[string];
  builder: ComponentBuilder;
}

const reserved = new Set([
  "Query", "Mutation", "Action", "true", "false", "null",
  "Count", "First", "Last", "Sum", "Avg", "Min", "Max", "Filter", "Sort", "Round", "Abs", "Floor", "Ceil", "Each",
  ...Object.keys(ACTION_STEPS),
]);

export class FigmaLibrary {
  private readonly components = new Map<string, FigmaComponent>();
  private runtimeLibrary?: ReturnType<typeof libraryFromDescription>;

  registerComponent(name: string, component: FigmaComponent): this {
    if (!/^[A-Z][A-Za-z0-9_]*$/.test(name) || reserved.has(name) ||
        Object.prototype.hasOwnProperty.call(defaultLibrarySpec.components, name) || this.components.has(name)) {
      throw new Error(`Cannot register the OpenUI component "${name}".`);
    }
    if (!component.signature.startsWith(`${name}(`) || component.schema.type !== "object") {
      throw new Error(`Provide a matching signature and an object schema for "${name}".`);
    }
    this.components.set(name, component);
    this.runtimeLibrary = undefined;
    return this;
  }

  builderFor(name: string): ComponentBuilder | undefined {
    return this.components.get(name)?.builder;
  }

  toSpec(): FigmaLibrarySpec {
    const spec = defaultLibrarySpec;
    if (!this.components.size) return spec;
    const components = { ...spec.components };
    const schema = {
      ...spec.schema,
      properties: { ...spec.schema.properties },
      $defs: { ...spec.schema.$defs },
    };
    for (const [name, { schema: definition, signature, description }] of this.components) {
      components[name] = { signature, description };
      schema.properties[name] = { $ref: `#/$defs/${name}` };
      schema.$defs[name] = definition;
    }
    return {
      ...spec, schema, components,
      componentGroups: [...(spec.componentGroups ?? []), { name: "Custom components", components: [...this.components.keys()] }],
    };
  }

  toRuntimeLibrary() {
    return this.runtimeLibrary ??= libraryFromDescription(this.toSpec());
  }
}
