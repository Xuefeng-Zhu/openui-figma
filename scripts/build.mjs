import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(root, process.argv[2] ?? "dist");
const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ["src/main.ts"],
  outfile: resolve(output, "code.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2017",
  // Figma scans the entire sandbox source for dynamic imports, even in comments.
  minifyWhitespace: true,
  metafile: true,
  define: { "process.env.NODE_ENV": '"production"' },
});

const imports = Object.values(metafile.outputs).flatMap((file) => file.imports);
if (imports.length) throw new Error(`The Figma sandbox bundle has external imports: ${JSON.stringify(imports)}`);
if (/\bimport\s*\(/.test(await readFile(resolve(output, "code.js"), "utf8"))) {
  throw new Error("The Figma sandbox rejects dynamic import syntax, including in comments and strings.");
}
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ["src/ui/index.ts"],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2017",
  write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const html = await readFile(resolve(root, "src/ui.html"), "utf8");
const panel = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
await writeFile(resolve(output, "ui.html"), html.replace("<!-- PANEL_SCRIPT -->", () => `<script>${panel}</script>`));
