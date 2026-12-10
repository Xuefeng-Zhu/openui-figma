import { copyFile } from "node:fs/promises";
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
  metafile: true,
  define: { "process.env.NODE_ENV": '"production"' },
});

const imports = Object.values(metafile.outputs).flatMap((file) => file.imports);
if (imports.length) throw new Error(`The Figma sandbox bundle has external imports: ${JSON.stringify(imports)}`);
await copyFile(resolve(root, "src/ui.html"), resolve(output, "ui.html"));
