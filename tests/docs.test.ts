import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

// Suite sizes change with every regression test. Docs describe what is
// covered and leave the counts to the test runner's output.
test.each(["README.md", "DEVELOPMENT.md", "GAP_REVIEW.md", "CONFORMANCE.md"])("%s does not hard-code test counts", (file) => {
  const text = readFileSync(file, "utf8");
  expect(text.match(/\b\d+ (?:plugin |interaction |plugin interaction )?tests\b/gi) ?? []).toEqual([]);
});
