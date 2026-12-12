import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
const commands = workflow.split("\n")
  .filter((line) => /run: .*\bnpm /.test(line))
  .map((line) => line.split("run: ")[1]);

test("CI checks every npm command", () => {
  expect(commands.map((command) => command.slice(command.indexOf("npm ")))).toEqual([
    "npm ci --no-audit --no-fund", "npm run typecheck", "npm test", "npm run build",
  ]);
});

// Replay the workflow with an exported Bash function so no real npm command runs.
test.skipIf(process.platform === "win32").each(commands)("%s checks output and status", (command) => {
  function probe(body: string) {
    return spawnSync("bash", ["-ec", `npm() { ${body}; }
export -f npm
${command}`], { encoding: "utf8" });
  }

  const stderr = probe('echo "SCRIPT ERROR: probe" >&2');
  expect(stderr.stderr).toContain("SCRIPT ERROR: probe");
  expect(stderr.status).toBe(1);

  const stdout = probe('echo "ERROR: probe"');
  expect(stdout.stdout).toContain("ERROR: probe");
  expect(stdout.status).toBe(1);

  expect(probe("return 7").status).toBe(7);
  const warning = probe('echo "WARNING: probe"');
  expect(warning.stdout).toContain("WARNING: probe");
  expect(warning.status).toBe(0);
});
