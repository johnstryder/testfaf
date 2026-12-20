// Head-to-head benchmark reporter: turns a vitest JSON report into one `H2H_RESULT {...}` log line,
// so a remote CI log carries the same summary the local lanes read from disk.
import { readFileSync } from "node:fs";
import { relative } from "node:path";

const path = process.argv[2] ?? "h2h.json";
let summary = { files: [], tests: 0, failed: 0, ok: false };
try {
  const r = JSON.parse(readFileSync(path, "utf-8"));
  const failed = r.numFailedTests ?? 0;
  summary = {
    files: (r.testResults ?? []).map((t) => relative(process.cwd(), t.name)).sort(),
    tests: r.numTotalTests ?? 0,
    failed,
    ok: (r.success ?? failed === 0) && (r.numFailedTestSuites ?? 0) === 0,
  };
} catch (err) {
  summary.error = String(err);
}
console.log(`H2H_RESULT ${JSON.stringify(summary)}`);
