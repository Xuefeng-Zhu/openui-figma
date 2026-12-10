import { generateSystemPrompt, type LibrarySpec, type SystemPromptOptions } from "@openuidev/lang-core";
import { defaultLibrarySpec } from "./default-library";
import { promptOptions } from "./default-library/spec.json";

export function promptForLibrary(library: LibrarySpec = defaultLibrarySpec, options?: SystemPromptOptions): string {
  return generateSystemPrompt({
    library,
    promptOptions: { ...promptOptions, bindings: true, ...options },
  });
}
