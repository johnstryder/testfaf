import * as Fs from "node:fs";
import * as Path from "node:path";

const MS_PER_DAY = 86_400_000;

/** Computes the age in days (rounded to 2 decimals) since `isoTimestamp`. */
export const ageDaysSince = (isoTimestamp: string, now: Date): number => {
  const diff = Math.max(0, now.getTime() - Date.parse(isoTimestamp));
  return Math.round((diff / MS_PER_DAY) * 100) / 100;
};

/** Computes an ISO expiry timestamp `ttlDays` after `from`. */
export const addDaysIso = (from: Date, days: number): string =>
  new Date(from.getTime() + days * MS_PER_DAY).toISOString();

/** True when `now` is at or past `expiresAt`. */
export const isExpired = (expiresAt: string, now: Date): boolean =>
  now.getTime() >= Date.parse(expiresAt);

/** True when `exitedAt` is within `windowDays` of `now`. */
export const withinReentryWindow = (
  exitedAt: string | null | undefined,
  windowDays: number,
  now: Date,
): boolean => {
  if (!exitedAt) return false;
  const elapsed = now.getTime() - Date.parse(exitedAt);
  return elapsed >= 0 && elapsed <= windowDays * MS_PER_DAY;
};

/**
 * Computes the exit bar (`requiredPasses`, `requiredHashes`) for a quarantine entry.
 * `reentryCount === 0` uses the base config thresholds (default 30 passes across >= 5 hashes);
 * each re-quarantine within the re-entry window raises the bar by `(reentryCount + 1)x`.
 */
export const exitBarFor = (
  basePasses: number,
  baseHashes: number,
  reentryCount: number,
): { readonly requiredPasses: number; readonly requiredHashes: number } => {
  const factor = Math.max(1, reentryCount + 1);
  return {
    requiredPasses: basePasses * factor,
    requiredHashes: baseHashes * factor,
  };
};

/**
 * Formats a top-level warning when active quarantined files exceed the repo's budget ratio.
 * Returns `null` when within budget or when `totalTestsInRepo === 0`.
 */
export const quarantineBudgetWarning = (
  activeCount: number,
  totalTestsInRepo: number,
  budgetRatio: number,
): string | null => {
  if (totalTestsInRepo <= 0 || activeCount <= 0) return null;
  const ratio = activeCount / totalTestsInRepo;
  if (ratio <= budgetRatio) return null;
  const pct = (ratio * 100).toFixed(1);
  const budgetPct = (budgetRatio * 100).toFixed(1);
  return `Quarantine budget exceeded: ${activeCount}/${totalTestsInRepo} test files (${pct}%) are quarantined (budget: ${budgetPct}%).`;
};

const CODEOWNERS_LOCATIONS = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"];

const codeownersPatternMatches = (pattern: string, file: string): boolean => {
  const normalizedFile = file.replace(/^\/+/, "");
  if (pattern === "*") return true;

  const anchored = pattern.startsWith("/");
  const dirOnly = pattern.endsWith("/");
  const clean = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!clean) return false;

  const regexBody = clean
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0/g, ".*");

  if (dirOnly) {
    const prefix = anchored ? `^${regexBody}/` : `(?:^|/)${regexBody}/`;
    return new RegExp(prefix).test(normalizedFile);
  }
  const hasSlash = clean.includes("/");
  const expr =
    anchored || hasSlash
      ? `^${regexBody}(?:/.*)?$`
      : `(?:^|/)${regexBody}(?:/.*)?$`;
  return new RegExp(expr).test(normalizedFile);
};

/**
 * Resolves the owner of `file` from the workspace's `CODEOWNERS` file (standard last-match-wins),
 * or returns `null` when no CODEOWNERS rule matches.
 */
export const resolveCodeowner = (rootDir: string, file: string): string | null => {
  for (const rel of CODEOWNERS_LOCATIONS) {
    const abs = Path.join(rootDir, rel);
    if (!Fs.existsSync(abs)) continue;
    const text = Fs.readFileSync(abs, "utf8");
    let matched: string | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const [pattern, ...owners] = parts;
      if (pattern && codeownersPatternMatches(pattern, file)) {
        matched = owners.join(" ");
      }
    }
    return matched;
  }
  return null;
};
