import { ACTION_STEPS, type ActionEvent, type LibraryJSONSchema, type LibrarySpec, type ToolSpec } from "@openuidev/lang-core";
import type { ToolProviderInput } from "@openuidev/lang-core/runtime";
import { defaultLibrarySpec } from "./default-library";
import { libraryFromDescription, type FunctionImplementation, type FunctionImplementations, type LibraryDescription } from "./library";
import type { ComponentBuilder } from "./renderer/components";
import { resolvePalette, type Theme, type ThemeTokens } from "./renderer/view";
import { withLocalTools } from "./tool-provider";

export type FigmaLibrarySpec = LibrarySpec & LibraryDescription;

export interface FigmaComponent {
  signature: string;
  description: string;
  reactiveProps?: readonly string[];
  schema: NonNullable<LibraryJSONSchema["$defs"]>[string];
  builder: ComponentBuilder;
}

export interface FigmaAction {
  signature: string;
  description: string;
  params: NonNullable<LibraryJSONSchema["actions"]>[string]["params"];
  handle: (event: ActionEvent) => void | Promise<void>;
}

export type FigmaFunction = NonNullable<LibraryJSONSchema["functions"]>[string] & {
  signature: string;
  description: string;
  fn: FunctionImplementation;
};

const reserved = new Set([
  "Query", "Mutation", "Action", "true", "false", "null",
  "Count", "First", "Last", "Sum", "Avg", "Min", "Max", "Filter", "Sort", "Round", "Abs", "Floor", "Ceil", "Each",
  ...Object.keys(ACTION_STEPS),
]);

export class FigmaLibrary {
  private readonly components = new Map<string, FigmaComponent>();
  private readonly actions = new Map<string, FigmaAction>();
  private readonly functions = new Map<string, FigmaFunction>();
  private readonly themes = new Map<Theme, ThemeTokens>();
  private provider = withLocalTools();
  private descriptors: ToolSpec[] = [];
  private runtimeLibrary?: ReturnType<typeof libraryFromDescription>;

  private checkRegistration(name: string, signature: string) {
    if (!/^[A-Z][A-Za-z0-9_]*$/.test(name) || reserved.has(name) ||
        Object.prototype.hasOwnProperty.call(defaultLibrarySpec.components, name) ||
        this.components.has(name) || this.actions.has(name) || this.functions.has(name)) {
      throw new Error(`Cannot register the OpenUI name "${name}".`);
    }
    if (!signature.startsWith(`${name}(`)) throw new Error(`Provide a matching signature for "${name}".`);
  }

  registerComponent(name: string, component: FigmaComponent): this {
    this.checkRegistration(name, component.signature);
    if (component.schema.type !== "object") throw new Error(`Provide an object schema for "${name}".`);
    this.components.set(name, component);
    this.runtimeLibrary = undefined;
    return this;
  }

  registerAction(name: string, action: FigmaAction): this {
    this.checkRegistration(name, action.signature);
    if (action.params.type !== "object") throw new Error(`Provide an object parameter schema for "${name}".`);
    this.actions.set(name, action);
    this.runtimeLibrary = undefined;
    return this;
  }

  registerFunction(name: string, definition: FigmaFunction): this {
    this.checkRegistration(name, definition.signature);
    if (definition.params.type !== "object") throw new Error(`Provide an object parameter schema for "${name}".`);
    this.functions.set(name, definition);
    this.runtimeLibrary = undefined;
    return this;
  }

  getFunctionImplementations(): FunctionImplementations {
    return new Map(Array.from(this.functions, ([name, { fn }]) => [name, fn]));
  }

  setThemeTokens(theme: Theme, tokens: ThemeTokens): this {
    resolvePalette(theme, tokens);
    this.themes.set(theme, { ...tokens, ...(tokens.chart ? { chart: [...tokens.chart] } : {}) });
    return this;
  }

  getThemeTokens(theme: Theme): Readonly<ThemeTokens> | undefined {
    return this.themes.get(theme);
  }

  setToolProvider(provider: ToolProviderInput, descriptors: ToolSpec[] = []): this {
    this.provider = withLocalTools(provider);
    this.descriptors = [...descriptors];
    return this;
  }

  getToolProvider() {
    return this.provider;
  }

  getToolSpecs(): ToolSpec[] {
    return [...this.descriptors];
  }

  handlerFor(name: string): FigmaAction["handle"] | undefined {
    return this.actions.get(name)?.handle;
  }

  builderFor(name: string): ComponentBuilder | undefined {
    return this.components.get(name)?.builder;
  }

  toSpec(): FigmaLibrarySpec {
    const spec = defaultLibrarySpec;
    if (!this.components.size && !this.actions.size && !this.functions.size) return spec;
    const components = { ...spec.components };
    const schema = {
      ...spec.schema,
      properties: { ...spec.schema.properties },
      $defs: { ...spec.schema.$defs },
    };
    for (const [name, { schema: definition, signature, description, reactiveProps }] of this.components) {
      components[name] = { signature, description, reactiveProps };
      schema.properties[name] = { $ref: `#/$defs/${name}` };
      schema.$defs[name] = definition;
    }
    const actions = { ...spec.actions };
    const actionSchemas = { ...spec.schema.actions };
    for (const [name, { signature, description, params }] of this.actions) {
      actions[name] = { signature, description };
      actionSchemas[name] = { description, params };
    }
    const functions = { ...spec.functions };
    const functionSchemas = { ...spec.schema.functions };
    for (const [name, { signature, description, params, returns }] of this.functions) {
      functions[name] = { signature, description };
      functionSchemas[name] = { description, params, returns };
    }
    const componentGroups = [...(spec.componentGroups ?? [])];
    if (this.components.size) componentGroups.push({ name: "Custom components", components: [...this.components.keys()] });
    return {
      ...spec, components, componentGroups, actions, functions,
      schema: { ...schema, actions: actionSchemas, functions: functionSchemas },
    };
  }

  toRuntimeLibrary() {
    return this.runtimeLibrary ??= libraryFromDescription(this.toSpec(), true, this.getFunctionImplementations());
  }
}
