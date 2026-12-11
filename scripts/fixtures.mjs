import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const revision = "1d57534909714a1006ad5614444a6bfb3532dc1d";
const path = "spec/fixtures/1.0";
const destination = fileURLToPath(new URL("../.fixtures/1.0", import.meta.url));
const checkout = mkdtempSync(join(tmpdir(), "openui-fixtures-"));
const git = (...args) => execFileSync("git", args, { cwd: checkout, stdio: "inherit" });

try {
  git("init", "--quiet");
  git("remote", "add", "origin", "https://github.com/thesysdev/openui.git");
  git("sparse-checkout", "set", "--no-cone", `/${path}/`);
  git("fetch", "--depth=1", "--filter=blob:none", "origin", revision);
  git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  rmSync(destination, { recursive: true, force: true });
  cpSync(join(checkout, path), destination, { recursive: true });
  console.log(`Fetched OpenUI 1.0 fixtures at ${revision} into .fixtures/1.0`);
} finally {
  rmSync(checkout, { recursive: true, force: true });
}
