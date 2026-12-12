const types = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

function invalid(path: string, expected: string): never {
  throw new Error(`Invalid OpenUI schema at ${path}. Expected ${expected}.`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkList(value: unknown, path: string, allowed?: Set<string>) {
  if (!Array.isArray(value) || (allowed && !value.length) ||
      !value.every(item => typeof item === "string" && (!allowed || allowed.has(item))) ||
      new Set(value).size !== value.length) {
    invalid(path, allowed
      ? `a type from ${Array.from(allowed).join(", ")} or a nonempty array of unique types`
      : "an array of unique property names");
  }
}

// Check schema positions only. Defaults and enum values are data, even when they contain schema keys.
export function checkSchema(value: unknown, path: string, objectRoot = false) {
  if (!isObject(value)) invalid(path, "a schema object");
  if (objectRoot && value.type !== "object") invalid(`${path}.type`, '"object"');
  if ("type" in value) {
    checkList(typeof value.type === "string" ? [value.type] : value.type, `${path}.type`, types);
  }
  for (const key of ["properties", "patternProperties", "$defs", "definitions"]) {
    if (!(key in value)) continue;
    const fields = value[key];
    if (!isObject(fields)) invalid(`${path}.${key}`, "an object of named schemas");
    for (const [name, schema] of Object.entries(fields)) checkSchema(schema, `${path}.${key}.${name}`);
  }
  if ("required" in value) checkList(value.required, `${path}.required`);
  if ("$ref" in value && typeof value.$ref !== "string") invalid(`${path}.$ref`, "a string reference");
  if ("enum" in value && (!Array.isArray(value.enum) || !value.enum.length)) invalid(`${path}.enum`, "a nonempty array");
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (!(key in value)) continue;
    const options = value[key];
    if (!Array.isArray(options) || !options.length) invalid(`${path}.${key}`, "a nonempty array of schemas");
    options.forEach((schema, index) => checkSchema(schema, `${path}.${key}[${index}]`));
  }
  for (const key of ["items", "additionalProperties", "not", "contains", "if", "then", "else"]) {
    if (key in value && typeof value[key] !== "boolean") checkSchema(value[key], `${path}.${key}`);
  }
}
