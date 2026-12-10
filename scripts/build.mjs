import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

export function buildMain({ entry = "src/language.ts", write = true } = {}) {
  return build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: "dist/code.js",
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2017",
    write,
    metafile: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await buildMain();
}
