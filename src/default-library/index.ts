import { libraryFromDescription } from "../library";
import { components, root, schema } from "./spec.json";

// Static preview reads the current value of input bindings for display on the canvas.
export const defaultLibrary = libraryFromDescription({ components, root, schema }, false);
export const interactiveLibrary = libraryFromDescription({ components, root, schema });
export type DefaultComponent = keyof typeof components;
