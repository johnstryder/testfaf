/**
 * The Cypress adapter: which files are specs and of which testing type, the shard command, and
 * the counts. Checked against Cypress 16.6.0; needs a `cypress.config.*` (Cypress 10 or later).
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { stripComments } from "./integrity.ts";

const CONFIG = /^cypress\.config\.[cm]?[jt]s$/;
const E2E_DEFAULT = ["cypress/e2e/**/*.cy.{js,jsx,ts,tsx}"];
const COMPONENT_DEFAULT = ["**/*.cy.{js,jsx,ts,tsx}"];

type TestingType = "e2e" | "component";

interface TestingConfig {
  readonly specs: ReadonlyArray<string>;
  readonly exclude: ReadonlyArray<string>;
}

export interface CypressSpecs {
  /** Every spec file, sorted. */
  readonly files: Array<string>;
  readonly typeOf: (file: string) => TestingType;
  /** False when a `specPattern` is not written out in the config, so Cypress' default was used. */
  readonly exact: boolean;
}

const STRING = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/;
const STRING_LIST = new RegExp(`^\\[(?:\\s*(?:${STRING.source})\\s*,?)*\\s*\\]`);

/** The text of `key: { ... }`, or null when its value is not an object literal. */
const objectOf = (code: string, key: TestingType): string | null => {
  const open = new RegExp(`\\b${key}["']?\\s*:\\s*\\{`).exec(code);
  if (!open) return null;
  const start = open.index + open[0].length;
  const token = new RegExp(`${STRING.source}|[{}]`, "g");
  token.lastIndex = start;
  let depth = 1;
  for (let m = token.exec(code); m; m = token.exec(code)) {
    if (m[0] === "{") depth++;
    else if (m[0] === "}" && --depth === 0) return code.slice(start, m.index);
  }
  return null;
};

/** The globs `key` is set to; undefined when it is not set, null when they can't be read from the text. */
const globsOf = (block: string, key: string): Array<string> | null | undefined => {
  const at = new RegExp(`\\b${key}\\b["']?\\s*(:?)\\s*`).exec(block);
  if (!at) return undefined;
  const value = block.slice(at.index + at[0].length);
  const text = at[1] ? (STRING_LIST.exec(value) ?? new RegExp(`^(?:${STRING.source})(?=\\s*(?:,|$))`).exec(value))?.[0] : undefined;
  if (text === undefined) return null;
  const globs = [...text.matchAll(new RegExp(STRING, "g"))].map((m) => m[0].slice(1, -1).replace(/^\.\//, ""));
  // Bun.Glob has no extglobs such as `*.@(cy|spec).ts`, and `${}` is not a literal.
  return globs.some((g) => /[?*+@!]\(|\$\{|\\/.test(g)) ? null : globs;
};

/** Like Cypress, a glob without a slash is matched against the file name. */
const matches = (file: string, globs: ReadonlyArray<string>): boolean =>
  globs.some((g) => new Bun.Glob(g).match(g.includes("/") ? file : Path.posix.basename(file)));

/** The specs of the project in `rootDir`; null when it has no Cypress config in its top folder. */
export const cypressSpecs = (rootDir: string, allFiles: ReadonlyArray<string>): CypressSpecs | null => {
  const config = allFiles.find((f) => CONFIG.test(f));
  if (config === undefined) return null;
  const code = stripComments(Fs.readFileSync(Path.join(rootDir, config), "utf-8"));
  const has = (key: TestingType) => new RegExp(`\\b${key}(?:["']?\\s*:|\\s*[,}])`).test(code);
  // A config that names neither gets both from somewhere the text does not show.
  const neither = !has("e2e") && !has("component");
  let exact = !neither;
  const read = (key: TestingType, defaults: ReadonlyArray<string>): TestingConfig | null => {
    if (!has(key) && !neither) return null;
    const block = objectOf(code, key);
    const specs = block === null ? null : globsOf(block, "specPattern");
    if (specs === null) exact = false;
    return { specs: specs ?? defaults, exclude: (block !== null && globsOf(block, "excludeSpecPattern")) || [] };
  };
  const e2e = read("e2e", E2E_DEFAULT);
  const component = read("component", COMPONENT_DEFAULT);

  const isE2e = (f: string) => e2e !== null && matches(f, e2e.specs);
  // Cypress leaves every file of the e2e pattern out of the component specs.
  const files = allFiles.filter((f) =>
    isE2e(f)
      ? !matches(f, e2e!.exclude)
      : component !== null && matches(f, component.specs) && !matches(f, component.exclude),
  );
  const typeOf = (f: string): TestingType =>
    component !== null && !isE2e(f) && (e2e === null || matches(f, component.specs)) ? "component" : "e2e";
  return { files, typeOf, exact };
};

/**
 * Runs a shard's e2e specs, then its component specs: one `cypress run` takes a single type.
 *
 * - Screenshots, videos and downloads go to the shard's temporary folder. Cypress empties those
 *   folders when it starts, so side-by-side shards would delete each other's files, and what is
 *   left in the project would become part of the next revision.
 * - Without a display, Cypress starts Xvfb on the first number that looks free, and shards
 *   starting together pick the same one. Here Xvfb picks its own (`-displayfd`).
 * - A `port` in the config serves one run at a time; `--port 0` takes a free one.
 * - `--spec` silently leaves out a file `specPattern` does not match, and the exit code is the
 *   number of failures modulo 256. Both would pass without the checks at the end of `run`.
 * - Cypress writes to a file: it exits without waiting for a pipe, which loses the end of a long
 *   output. The file is shown as it grows, so a shard that times out still says how far it got.
 *   The counts come from the whole file, as testfaf keeps only the start of a long output.
 */
const SCRIPT = `
cypress=$1 status=0 xvfb=
command -v "$cypress" >/dev/null 2>&1 || { echo "[testfaf] $cypress not found: install it to run these tests" >&2; exit 127; }
d=$(mktemp -d) || exit 1
trap '[ -z "$xvfb" ] || kill "$xvfb" 2>/dev/null; rm -rf "$d"' EXIT
if [ "$(uname)" = Linux ] && [ -z "$DISPLAY" ] && command -v Xvfb >/dev/null 2>&1; then
  Xvfb -displayfd 3 -screen 0 1280x1024x24 -nolisten tcp 3>"$d/display" >/dev/null 2>&1 &
  xvfb=$! tries=0
  while [ ! -s "$d/display" ] && [ $tries -lt 100 ] && kill -0 "$xvfb" 2>/dev/null; do sleep 0.1; tries=$((tries + 1)); done
  if [ -s "$d/display" ]; then DISPLAY=":$(cat "$d/display")"; export DISPLAY; fi
fi
run() {
  [ "$2" -gt 0 ] || return 0
  : >"$d/log"
  rm -f "$d/live"
  mkfifo "$d/live"
  tail -n +1 -f "$d/log" >"$d/live" 2>/dev/null &
  follow=$!
  while IFS= read -r line; do [ "$line" = "$d" ] && break; printf '%s\\n' "$line"; done <"$d/live" &
  show=$!
  "$cypress" run "$1" --spec "$3" --config "screenshotsFolder=$d/screenshots,videosFolder=$d/videos,downloadsFolder=$d/downloads" --port 0 >"$d/log"
  code=$?
  printf '\\n%s\\n' "$d" >>"$d/log"
  wait "$show"
  kill "$follow" 2>/dev/null
  set -- "$1" "$2" "$3" $(sed "s/$(printf '\\033')\\[[0-9;]*m//g" "$d/log" | awk '
    $1 == "│" && $4 == "│" && NF == 4 { n[$2] += $3; if ($2 == "Passing:") specs++ }
    END { print specs + 0, n["Passing:"] + 0, n["Failing:"] + 0, n["Pending:"] + n["Skipped:"] + 0 }')
  echo "[testfaf] cypress $1: $5 passed, $6 failed, $7 skipped" >&2
  if [ "$code" = 0 ] && [ "$4" != "$2" ]; then
    echo "[testfaf] Cypress ran $4 of the $2 spec files it was given ($3). Do the others match specPattern for $1?" >&2
    code=1
  fi
  [ "$code" = 0 ] && [ "$6" -gt 0 ] && code=1
  [ "$code" = 0 ] || status=$code
}
run --e2e "$2" "$3"
run --component "$4" "$5"
exit $status`.trim();

export const cypressCommand = (opts: {
  readonly rootDir: string;
  readonly bin: string;
  readonly files: ReadonlyArray<string>;
  readonly filter: string | undefined;
}): ReadonlyArray<string> => {
  if (opts.filter !== undefined) {
    // Running everything instead would report tests nobody asked for as the filter's result.
    const message = "[testfaf] Cypress cannot pick tests by name: drop the filter and pass spec files instead.";
    return ["sh", "-c", 'echo "$1" >&2; exit 2', "sh", message];
  }
  const typeOf = cypressSpecs(opts.rootDir, topFiles(opts.rootDir))?.typeOf ?? (() => "e2e" as const);
  const e2e = opts.files.filter((f) => typeOf(f) === "e2e");
  const component = opts.files.filter((f) => typeOf(f) === "component");
  return [
    "sh", "-c", SCRIPT, "sh", opts.bin,
    String(e2e.length), e2e.join(","), String(component.length), component.join(","),
  ];
};

const topFiles = (rootDir: string): Array<string> => {
  try {
    return Fs.readdirSync(rootDir);
  } catch {
    return [];
  }
};

/**
 * Adds up the counts the script reports, one line for each testing type. `it.skip` and tests not
 * reached because a hook failed are both skipped; a spec that does not load is one failure.
 */
export const parseCypressCounts = (output: string, exitCode: number) => {
  const lines = [...output.matchAll(/^\[testfaf\] cypress --\w+: (\d+) passed, (\d+) failed, (\d+) skipped$/gm)];
  const sum = (i: number) => lines.reduce((n, m) => n + Number(m[i]), 0);
  return { passed: sum(1), failed: sum(2) || (exitCode === 0 ? 0 : 1), skipped: sum(3) };
};
