import type { LibrarySpec } from "@openuidev/lang-core";
import type { LibraryDescription } from "../library";
import { componentGroups, components, root, schema } from "./spec.json";

export type DefaultComponent = keyof typeof components;

const reactiveProps: Partial<Record<DefaultComponent, readonly string[]>> = {
  Callout: ["visible"],
  Input: ["value"],
  TextArea: ["value"],
  Select: ["value"],
  DatePicker: ["value"],
  Slider: ["value"],
  CheckBoxGroup: ["value"],
  RadioGroup: ["value"],
  SwitchGroup: ["value"],
  Modal: ["open"],
};

const componentSpecs: LibraryDescription["components"] = {};
for (const name of Object.keys(components) as DefaultComponent[]) {
  componentSpecs[name] = { ...components[name], reactiveProps: reactiveProps[name] ?? [] };
}

export const defaultLibrarySpec: LibrarySpec & LibraryDescription = { componentGroups, root, schema, components: componentSpecs };
