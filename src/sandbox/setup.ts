import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";
import type { RunnerKind } from "../schema.ts";
import type { ShardSetup } from "./shard-script.ts";

const SETUP_TIMEOUT_MS = 5 * 60 * 1000;
const JS_RUNNERS = new Set<RunnerKind>(["bun", "vitest", "jest", "playwright", "node-test"]);
const MANIFEST =
  /(?:^|\/)(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc\.yml|package-lock\.json|\.npmrc|requirements[^/]*\.txt|pyproject\.toml|setup\.py|setup\.cfg|uv\.lock)$/;

const jsInstall = (has: (f: string) => boolean): string => {
  if (has("pnpm-lock.yaml")) return "corepack pnpm install --frozen-lockfile";
  if (has("yarn.lock")) return "corepack yarn install";
  if (has("package-lock.json")) return "npm ci --no-audit --no-fund";
  if (has("bun.lock") || has("bun.lockb")) return "bun install --frozen-lockfile";
  return "bun install";
};

const pyInstall = (has: (f: string) => boolean): string =>
  [
    "command -v uv >/dev/null || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin INSTALLER_NO_MODIFY_PATH=1 sh",
    "uv venv --clear .venv",
    "uv pip install --python .venv/bin/python pytest",
    ...["requirements.txt", "requirements-dev.txt", "requirements-test.txt"]
      .filter(has)
      .map((f) => `uv pip install --python .venv/bin/python -r ${f}`),
    ...(has("pyproject.toml") || has("setup.py")
      ? ["uv pip install --python .venv/bin/python -e ."]
      : []),
  ].join(" && ");

/** Dependency install for a fresh container, or undefined when nothing is needed. */
export const planSetup = (
  rootDir: string,
  files: ReadonlyArray<string>,
  runner: RunnerKind | undefined,
): ShardSetup | undefined => {
  if (!runner) return undefined;
  const set = new Set(files);
  const has = (f: string) => set.has(f);

  let script: string | undefined;
  if (JS_RUNNERS.has(runner) && has("package.json")) {
    script = `export COREPACK_ENABLE_DOWNLOAD_PROMPT=0; ${jsInstall(has)}`;
    if (runner === "playwright") script += " && npx playwright install chromium";
  } else if (
    runner === "pytest" &&
    files.some((f) => /^(?:requirements[^/]*\.txt|pyproject\.toml|setup\.py)$/.test(f))
  ) {
    script = pyInstall(has);
  }
  if (!script) return undefined;

  const hash = Crypto.createHash("sha256").update(script);
  for (const f of files.filter((x) => MANIFEST.test(x)).sort()) {
    hash.update("\0").update(f).update("\0").update(Fs.readFileSync(Path.join(rootDir, f)));
  }
  return { key: hash.digest("hex"), script, timeoutMs: SETUP_TIMEOUT_MS };
};
