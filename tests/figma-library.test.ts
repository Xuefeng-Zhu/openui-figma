import { expect, test } from "vitest";
import { FigmaLibrary, type FigmaComponent } from "../src/figma-library";

const slot: FigmaComponent = {
  signature: "InventorySlot(item: string, quantity?: integer)",
  description: "Display an inventory item.",
  schema: {
    type: "object",
    properties: { item: { type: "string" }, quantity: { type: "integer", default: 1 } },
    required: ["item"],
  },
  builder: ({ caption, render }) => render(caption("item")),
};

test.each<[Record<string, unknown>, string]>([
  [{ properties: { item: { type: "invalid" } }, required: "item" }, "properties.item.type"],
  [{ required: "item" }, "required"],
  [{ required: ["item", "item"] }, "required"],
  [{ required: [42] }, "required"],
  [{ properties: [] }, "properties"],
  [{ properties: { item: null } }, "properties.item"],
  [{ properties: { item: { type: "array", items: { type: ["string", "invalid"] } } } }, "properties.item.items.type"],
  [{ properties: { item: { anyOf: [{}, { $ref: 1 }] } } }, "properties.item.anyOf[1].$ref"],
])("rejects malformed component schemas at registration (%j)", (fields, path) => {
  const library = new FigmaLibrary();
  const runtime = library.toRuntimeLibrary();
  const schema = { ...slot.schema, ...fields } as FigmaComponent["schema"];
  expect(() => library.registerComponent("InventorySlot", { ...slot, schema })).toThrow(`InventorySlot.schema.${path}`);
  expect(library.toRuntimeLibrary()).toBe(runtime);
  expect(runtime.toJSONSchema().$defs?.InventorySlot).toBeUndefined();
  library.registerComponent("InventorySlot", slot);
  expect(library.toRuntimeLibrary().toJSONSchema().$defs?.InventorySlot).toEqual(slot.schema);
});

test("checks action and function parameters and function return schemas before publishing them", () => {
  const library = new FigmaLibrary();
  const definition = {
    signature: "Lookup(item: string)", description: "Look up an item.",
    params: { type: "object", properties: { item: { type: "invalid" } } },
  };
  expect(() => library.registerAction("Lookup", { ...definition, handle() {} })).toThrow("Lookup.params.properties.item.type");
  expect(() => library.registerFunction("Lookup", { ...definition, fn: String })).toThrow("Lookup.params.properties.item.type");
  expect(() => library.registerFunction("Lookup", {
    ...definition, params: slot.schema, returns: { type: "array", items: { type: "invalid" } }, fn: String,
  })).toThrow("Lookup.returns.items.type");
  expect(library.handlerFor("Lookup")).toBeUndefined();
  expect(library.getFunctionImplementations().has("Lookup")).toBe(false);
});

test("rejects invalid, reserved and duplicate extension names and mismatched signatures", () => {
  const library = new FigmaLibrary();
  for (const name of ["inventorySlot", "_Inventory", "Stack", "ActionExpression", "Query", "Sum"]) {
    expect(() => library.registerComponent(name, { ...slot, signature: `${name}()` })).toThrow(name);
  }
  expect(() => library.registerComponent("Other", slot)).toThrow("signature");
  library.registerComponent("InventorySlot", slot);
  expect(() => library.registerComponent("InventorySlot", slot)).toThrow("InventorySlot");
  expect(() => library.registerAction("InventorySlot", {
    signature: slot.signature, description: slot.description, params: slot.schema, handle() {},
  })).toThrow("InventorySlot");
});
