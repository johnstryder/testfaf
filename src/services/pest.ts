/**
 * Pest (PHP). Built on PHPUnit, but `phpunit` refuses to load a Pest test file, while `pest` also
 * runs PHPUnit classes. So in a project with Pest, `pest` runs every PHP test.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { optionValue } from "./args.ts";

const read = (rootDir: string, rel: string): string | null => {
  try {
    return Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
  } catch {
    return null;
  }
};

/** Whether the project in `rootDir` uses Pest. `vendor/` is often not uploaded, so composer.json counts too. */
export const usesPest = (rootDir: string): boolean => {
  if (Fs.existsSync(Path.join(rootDir, "vendor/bin/pest")) || Fs.existsSync(Path.join(rootDir, "tests/Pest.php"))) return true;
  try {
    const composer = JSON.parse(read(rootDir, "composer.json") ?? "{}");
    return Object.keys({ ...composer.require, ...composer["require-dev"] }).some((name) => name.startsWith("pestphp/pest"));
  } catch {
    return false;
  }
};

const attr = (attrs: string, name: string): string | undefined =>
  new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`).exec(attrs)?.[1];

/** Whether `rel` is `path` or lies under it. PHPUnit allows `*` for a folder's name in a path. */
const under = (rel: string, path: string): boolean => {
  const p = Path.posix.normalize(path.trim()).replace(/\/+$/, "");
  if (p === "." || rel === p || rel.startsWith(`${p}/`)) return true;
  return p.includes("*") && new Bun.Glob(`${p}/**`).match(rel);
};

/**
 * The files `pest` would run: those the test suites in the PHPUnit config name, or every
 * `*Test.php` when there is no config, or its suites name nothing here.
 */
export const pestTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> => {
  const byName = allFiles.filter((f) => f.endsWith("Test.php"));
  // PHPUnit's own order: it reads the first one that exists.
  const config = ["phpunit.xml", "phpunit.dist.xml", "phpunit.xml.dist"].find((f) => allFiles.includes(f));
  const xml = (config && read(rootDir, config))?.replace(/<!--[\s\S]*?-->/g, "");
  const found = new Set<string>();
  for (const [, suite] of (xml || "").matchAll(/<testsuite\b[^>]*>([\s\S]*?)<\/testsuite>/g)) {
    const entries = [...suite!.matchAll(/<(directory|file|exclude)\b([^>]*)>([^<]*)<\/\1>/g)];
    const excluded = entries.filter((e) => e[1] === "exclude").map((e) => e[3]!);
    for (const [, tag, attrs, path] of entries) {
      if (tag === "exclude") continue;
      const prefix = attr(attrs!, "prefix") ?? "";
      const suffix = attr(attrs!, "suffix") ?? "Test.php";
      for (const f of allFiles) {
        if (!under(f, path!) || excluded.some((e) => under(f, e))) continue;
        if (tag === "file" || (f.endsWith(suffix) && Path.posix.basename(f).startsWith(prefix))) found.add(f);
      }
    }
  }
  return found.size > 0 ? allFiles.filter((f) => found.has(f)) : byName;
};

/** Pest up to 2.20 (on a PHPUnit before 10.4) runs only the first file it is given, and still succeeds. */
const takesOneFile = (rootDir: string): boolean => {
  try {
    const installed = JSON.parse(read(rootDir, "vendor/composer/installed.json") ?? "{}");
    const pest = installed.packages?.find((p: { name?: string }) => p.name === "pestphp/pest");
    return /^v?(1|2\.(1?\d|20))\./.test(pest?.version ?? "");
  } catch {
    return false;
  }
};

export const pestCommand = (rootDir: string, files: ReadonlyArray<string>, filter?: string): Array<string> => {
  const local = Path.join(rootDir, "vendor/bin/pest");
  const bin = Fs.existsSync(local) ? local : "pest";
  const options = filter ? optionValue("--filter", "--filter", filter) : [];
  if (files.length > 1 && takesOneFile(rootDir)) {
    const pass = options.length === 1 ? '"--filter=$filter"' : '${filter:+--filter "$filter"}';
    const each = `bin=$1 filter=$2; shift 2; code=0; for f; do "$bin" "$f" ${pass} || code=$?; done; exit $code`;
    return ["sh", "-c", each, "sh", bin, filter ?? "", ...files];
  }
  return [bin, ...files, ...options];
};

/** Pest's summaries, each `Tests:    1 todo, 2 failed, 5 passed (6 assertions)` above the time taken. */
const summaries = (output: string): Array<string> =>
  [...output.matchAll(/^ *Tests: +(\d+ [^\n]+)\n+ *(?:Duration|Time): /gm)].map((m) => m[1]!);

/** A filter that matches nothing in the shard's files: Pest 4+ then exits with 1. */
export const pestFoundNoTests = (output: string): boolean =>
  /^ *INFO +No tests found\. *$/m.test(output) && summaries(output).length === 0;

export const parsePestOutput = (
  output: string,
  exitCode: number,
): { readonly passed: number; readonly failed: number; readonly skipped: number } => {
  const totals = summaries(output).join(", ");
  const sum = (words: string) =>
    [...totals.matchAll(new RegExp(`(\\d+) (?:${words})\\b`, "g"))].reduce((n, m) => n + Number(m[1]), 0);
  return {
    // Pest lists these apart from "passed", but such a test ran and did not fail.
    passed: sum("passed|risky|warnings?|deprecated|notices?"),
    failed: sum("failed") || (exitCode === 0 ? 0 : 1),
    skipped: sum("skipped|todos?|incomplete"),
  };
};
