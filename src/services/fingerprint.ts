import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";

/**
 * Caches that tools rewrite on every run. They never decide a test's result, and counting
 * them would make every run look new.
 */
const TOOL_CACHES = new Set([
  ".git",
  ".cache",
  ".vite",
  ".vite-temp",
  ".vitest",
  "__pycache__",
  ".pytest_cache",
  "Testing", // ctest's logs, inside build/
]);

type Hasher = Crypto.Hash;

/** Length first, so no two different lists of values can hash the same. */
const add = (hasher: Hasher, value: string | Buffer) => {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  hasher.update(`${bytes.length}:`);
  hasher.update(bytes);
};

const sorted = (dir: string): Array<Fs.Dirent> =>
  Fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));

/**
 * Hash of everything a test can see in a revision: every file in every folder, whether it
 * can be executed, and where each link within the project points. What lies behind a link
 * that leads out of the project is covered by `linkedFingerprint`.
 */
export const computeSnapshotHash = (
  rootDir: string,
): { readonly hash: string; readonly fileCount: number } => {
  const hasher = Crypto.createHash("sha256");
  let fileCount = 0;
  const visit = (dir: string, relDir: string) => {
    for (const entry of sorted(dir)) {
      const abs = Path.join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        add(hasher, "dir");
        add(hasher, rel);
        visit(abs, rel);
      } else if (entry.isSymbolicLink()) {
        add(hasher, "link");
        add(hasher, rel);
        const target = Fs.readlinkSync(abs);
        add(hasher, Path.isAbsolute(target) ? "outside" : target);
      } else if (entry.isFile()) {
        fileCount++;
        add(hasher, Fs.statSync(abs).mode & 0o111 ? "program" : "file");
        add(hasher, rel);
        add(hasher, Fs.readFileSync(abs));
      }
    }
  };
  visit(rootDir, "");
  return { hash: hasher.digest("hex"), fileCount };
};

/**
 * State of everything a revision only links to, such as `node_modules`. It can change after
 * the upload, so this is read before every run. Sizes and times, not contents: installed
 * packages can be hundreds of thousands of files. Empty when the revision links to nothing.
 */
export const linkedFingerprint = (rootDir: string): string => {
  const root = Fs.realpathSync(rootDir);
  const hasher = Crypto.createHash("sha256");
  const seen = new Set<string>();
  let links = 0;
  const note = (path: string, stat: Fs.Stats) =>
    add(hasher, `${path}|${stat.size}|${stat.mtimeMs}|${stat.ino}|${stat.mode}`);

  const follow = (link: string) => {
    let real: string;
    let stat: Fs.Stats;
    try {
      real = Fs.realpathSync(link);
      stat = Fs.statSync(real);
    } catch {
      add(hasher, "broken link");
      return;
    }
    // Links within the project lead to files the snapshot hash already covers.
    if (real === root || real.startsWith(root + Path.sep)) return;
    links++;
    add(hasher, real);
    if (stat.isDirectory()) walk(real);
    else if (!seen.has(real)) {
      seen.add(real);
      note(real, stat);
    }
  };
  const walk = (dir: string) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    add(hasher, dir);
    // Rust rebuilds this folder from the sources itself; only a prebuilt archive is an input.
    const onlyArchive = Path.basename(dir) === "target";
    for (const entry of sorted(dir)) {
      if (TOOL_CACHES.has(entry.name) || (onlyArchive && entry.name !== "nextest.tar.zst")) continue;
      const abs = Path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isSymbolicLink()) follow(abs);
      else if (entry.isFile()) note(abs, Fs.lstatSync(abs));
    }
  };
  const findLinks = (dir: string) => {
    for (const entry of sorted(dir)) {
      if (entry.name === ".testfaf") continue; // What testfaf built itself.
      const abs = Path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        add(hasher, Path.relative(rootDir, abs));
        follow(abs);
      } else if (entry.isDirectory()) findLinks(abs);
    }
  };
  findLinks(rootDir);
  return links === 0 ? "" : hasher.digest("hex");
};
