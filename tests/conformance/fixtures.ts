import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import { libraryFromDescription } from "../../src/library";

const downloaded = fileURLToPath(new URL("../../.fixtures/1.0/", import.meta.url));
const sibling = fileURLToPath(new URL("../../../openui/spec/fixtures/1.0/", import.meta.url));
const fixtureRoot = resolve(process.env.OPENUI_FIXTURES ?? (existsSync(downloaded) ? downloaded : sibling));
if (!existsSync(fixtureRoot)) {
  throw new Error(`OpenUI fixtures missing at ${fixtureRoot}. Run npm run fixtures or set OPENUI_FIXTURES.`);
}
const folders = (...parts: string[]) => readdirSync(join(fixtureRoot, ...parts), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

export const fixtureIds = folders().flatMap((area) => folders(area).map((name) => `${area}/${name}`));
export const exists = (...parts: string[]) => existsSync(join(fixtureRoot, ...parts));
export const read = (...parts: string[]) => readFileSync(join(fixtureRoot, ...parts), "utf8");
export const readJson = (...parts: string[]): unknown => JSON.parse(read(...parts));
export const dict = z.record(z.string(), z.unknown());

const schemaDef = z.looseObject({
  properties: dict.optional(),
  required: z.array(z.string()).optional(),
  description: z.string().optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  anyOf: z.array(dict).optional(),
});
const call = z.looseObject({
  description: z.string().optional(),
  params: schemaDef,
  returns: dict.optional(),
});
export const spec = z.object({
  root: z.string(),
  schema: z.looseObject({
    $defs: z.record(z.string(), schemaDef),
    properties: dict,
    functions: z.record(z.string(), call).optional(),
    actions: z.record(z.string(), call).optional(),
  }),
  components: z.record(z.string(), z.object({ signature: z.string(), description: z.string() })),
}).parse(readJson("library.json"));

export const library = libraryFromDescription(spec);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
