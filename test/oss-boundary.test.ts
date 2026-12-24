// Fails when hosted-product code lands in the open-source testfaf repo (see AGENTS.md).
import { expect, test } from "bun:test";

const FORBIDDEN =
  "TenantPool|cfg\\.tenant|QuotaExceededError|\\bacct_|account_id|x-testfaf-account-id|checkoutUrl|tfaf_live_|https://testfaf\\.dev";

const git = (...args: string[]) => {
  const run = Bun.spawnSync(["git", ...args], { cwd: `${import.meta.dir}/..` });
  return { code: run.exitCode, out: run.stdout.toString().trim() };
};

// Snapshots without .git cannot be checked, so skip visibly instead of passing.
const tracked = Bun.which("git") !== null && git("ls-files", "src").out !== "";

test.skipIf(!tracked)("no hosted-product code in the open-source engine", () => {
  expect(git("ls-files", "src/hosted", "deploy/hosted").out).toBe("");
  const hits = git("grep", "-nIE", FORBIDDEN, "--", "src", "deploy", "action.yml", "docs");
  expect(hits.out).toBe("");
  expect(hits.code).toBe(1); // 1 = no matches; anything higher is a git error
});
