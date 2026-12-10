import type { LibrarySpec } from "@openuidev/lang-core";
import type { LibraryDescription } from "../library";
import { componentGroups, components, root, schema } from "./spec.json";

export const defaultLibrarySpec: LibrarySpec & LibraryDescription = { componentGroups, components, root, schema };
export type DefaultComponent = keyof typeof components;
