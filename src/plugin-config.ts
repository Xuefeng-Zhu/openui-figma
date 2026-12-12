import { FigmaLibrary } from "./figma-library";

// Both bundles load these registrations. Functions run in previews and on the live canvas.
export const pluginLibrary = new FigmaLibrary();
export let librarySetupError: string | undefined;

export function configurePluginLibrary(register: (library: FigmaLibrary) => void) {
  try {
    register(pluginLibrary);
  } catch (error) {
    librarySetupError = `OpenUI library setup failed in plugin-config.ts. ${error instanceof Error ? error.message : String(error)}`;
  }
}

configurePluginLibrary((pluginLibrary) => {
  // Add extension registrations here so both bundles can start and report setup errors.
});
