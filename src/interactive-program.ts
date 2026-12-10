import type { ActionEvent, OpenUIError } from "@openuidev/lang-core";
import { createRendererRuntime, type ToolProviderInput } from "@openuidev/lang-core/runtime";
import type { FormValidation } from "./form-validation";
import { FigmaLibrary } from "./figma-library";
import { prepareInteractions } from "./interactions";
import type { FieldValue } from "./protocol";

const localTools: ToolProviderInput = Object.assign(Object.create(null), {
  async validate_workspace_name({ name }: Record<string, unknown>) {
    if (typeof name !== "string" || !name.trim()) throw new Error("Enter a workspace name before saving.");
    return { name: name.trim() };
  },
});

export class InteractiveProgram {
  private readonly runtime;
  private unsubscribe?: () => void;
  private errors: OpenUIError[] = [];
  private readonly validation: FormValidation = { edited: new Set(), submitted: new Set() };
  private edits: ReturnType<typeof prepareInteractions>["edits"] = new Map();

  constructor(
    readonly id: number, readonly source: string, onAction: (event: ActionEvent) => void,
    library = new FigmaLibrary(),
  ) {
    this.runtime = createRendererRuntime({
      library: library.toRuntimeLibrary(),
      toolProvider: () => localTools,
      callbacks: () => ({ onAction, onError: (errors) => { this.errors = errors; } }),
    });
  }

  mount(onChange: () => void) {
    this.runtime.mount();
    this.unsubscribe = this.runtime.subscribe(onChange);
  }

  dispose() {
    this.unsubscribe?.();
    this.runtime.unmount();
  }

  render() {
    this.runtime.render(this.source, false);
    this.runtime.commit();
    const { tree: { root }, view } = this.runtime.render(this.source, false);
    this.runtime.commit();
    const display = root && prepareInteractions(root, view, this.validation);
    this.edits = display?.edits ?? new Map();
    return {
      root: display?.root ?? null, actions: display?.actions, fields: display?.fields ?? [], fieldErrors: display?.fieldErrors,
      state: view.store.getSnapshot(), errors: this.errors,
    };
  }

  edit(field: string, value: FieldValue) {
    this.edits.get(field)?.(value);
  }
}
