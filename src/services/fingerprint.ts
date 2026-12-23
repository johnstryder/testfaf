import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as FsP from "node:fs/promises";
import * as Path from "node:path";

/**
 * Caches that tools rewrite on every run, directly inside a linked folder such as
 * `node_modules/.vite` or `build/Testing` (ctest's logs). They never decide a test's result,
 * and counting them would make every run look new. Deeper down a folder of the same name is
 * a package's own files, so it counts.
 */
const TOOL_CACHES = new Set([
  ".git",
  ".cache",
  ".vite",
  ".vite-temp",
  ".vitest",
  ".pytest_cache",
  "Testing",
]);

/**
 * Folders a revision links to as a whole, or entry by entry when some of their entries lead
 * back into the project (a pnpm workspace's `node_modules`). In the second case a tool cache
 * directly inside is a link of its own, and is left out just the same.
 */
const LINKED_FOLDERS = new Set(["node_modules", ".venv", "venv", ".pixi", "target", "build"]);

/** Python's compiled copies of the files next to them, which are counted themselves. */
const COMPILED = "__pycache__";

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
      // Lake checks these against the sources by hash, and a run adds to them.
      if (relDir.split("/").pop() === ".lake" && (entry.name === "build" || entry.name === "config")) continue;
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
 * packages can be hundreds of thousands of files. Empty when the revision links to nothing;
 * `null` when something could not be read, as then a change could go unseen and no cached
 * result may answer for this run.
 */
export const linkedFingerprint = async (rootDir: string): Promise<string | null> => {
  let root: string;
  try {
    root = await FsP.realpath(rootDir);
  } catch {
    return null;
  }
  const hasher = Crypto.createHash("sha256");
  const seen = new Set<string>();
  let links = 0;
  const note = (path: string, stat: Fs.Stats) =>
    add(hasher, `${path}|${stat.size}|${stat.mtimeMs}|${stat.ino}|${stat.mode}`);
  const list = async (dir: string) =>
    (await FsP.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));

  /** `top` when the link is in the revision itself, so its target is a linked folder. */
  const follow = async (link: string, top: boolean) => {
    let real: string;
    let stat: Fs.Stats;
    try {
      real = await FsP.realpath(link);
      stat = await FsP.stat(real);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") throw e;
      links++;
      add(hasher, `broken|${link}`);
      return;
    }
    // Links within the project lead to files the snapshot hash already covers.
    if (real === root || real.startsWith(root + Path.sep)) return;
    links++;
    add(hasher, real);
    if (stat.isDirectory()) await walk(real, top);
    else if (!seen.has(real)) {
      seen.add(real);
      note(real, stat);
    }
  };
  const walk = async (dir: string, top: boolean) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    add(hasher, dir);
    // Rust rebuilds a linked `target` from the sources itself; only a prebuilt archive is an input.
    const onlyArchive = top && Path.basename(dir) === "target";
    const entries = (await list(dir)).filter(
      (entry) =>
        entry.name !== COMPILED &&
        !(top && TOOL_CACHES.has(entry.name)) &&
        !(onlyArchive && entry.name !== "nextest.tar.zst"),
    );
    const stats = await Promise.all(
      entries.map((entry) => (entry.isFile() ? FsP.lstat(Path.join(dir, entry.name)) : null)),
    );
    for (const [i, entry] of entries.entries()) {
      const abs = Path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs, false);
      else if (entry.isSymbolicLink()) await follow(abs, false);
      else if (entry.isFile()) note(abs, stats[i]!);
    }
  };
  const findLinks = async (dir: string) => {
    for (const entry of await list(dir)) {
      if (entry.name === ".testfaf") continue; // What testfaf built itself.
      const abs = Path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (TOOL_CACHES.has(entry.name) && LINKED_FOLDERS.has(Path.basename(dir))) continue;
        add(hasher, Path.relative(rootDir, abs));
        await follow(abs, true);
      } else if (entry.isDirectory()) await findLinks(abs);
    }
  };
  try {
    await findLinks(rootDir);
  } catch {
    return null;
  }
  return links === 0 ? "" : hasher.digest("hex");
};
