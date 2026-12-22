/**
 * Maestro (https://docs.maestro.dev): UI flows written in YAML, one flow per file. testfaf runs
 * its **web** flows, those whose header names a `url`, in headless Chromium. A flow with an
 * `appId` needs an Android emulator or iOS simulator, which no isolation backend starts.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";

const read = (abs: string): string | null => {
  try {
    return Fs.readFileSync(abs, "utf-8");
  } catch {
    return null;
  }
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strings = (v: unknown): Array<string> =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.map(String) : [];

interface Flow {
  readonly platform: "web" | "mobile";
  readonly name: string;
  readonly tags: ReadonlyArray<string>;
}

/** What the header above a flow's `---` says, or null when the file is not a flow. */
const readFlow = (rootDir: string, rel: string): Flow | null => {
  const text = read(Path.join(rootDir, rel));
  const header = text?.replace(/^\uFEFF?(?:\s*#.*\n|\s*\n)*---[ \t]*\r?\n/, "").match(/^([\s\S]*?)^---/m)?.[1];
  if (header === undefined) return null;
  const stem = Path.posix.basename(rel).replace(/\.ya?ml$/, "");
  let config: unknown;
  try {
    config = Bun.YAML.parse(header);
  } catch {
    // A flow an edit broke stays a test, so that Maestro reports it instead of it going missing.
    return /^url\s*:/m.test(header) ? { platform: "web", name: stem, tags: [] } : null;
  }
  if (!isRecord(config) || (config.url == null && config.appId == null)) return null;
  return {
    platform: config.url != null ? "web" : "mobile",
    name: config.name == null ? stem : String(config.name),
    tags: strings(config.tags),
  };
};

// Maestro reads its patterns as Java globs, where "**/" stands for at least one folder.
const javaGlob = (glob: string): RegExp => {
  let groups = 0;
  const source = glob.replace(/\*\*|\\.|\[[^\]]*\]|[\s\S]/g, (t) => {
    if (t === "**") return ".*";
    if (t === "*") return "[^/]*";
    if (t === "?") return "[^/]";
    if (t.length > 1 && t[0] === "[") return t.replace(/^\[!/, "[^");
    if (t === "{") return groups++, "(?:";
    if (t === "}" && groups > 0) return groups--, ")";
    if (t === "," && groups > 0) return "|";
    return t.length > 1 ? t : t.replace(/[.+^$()|[\]{}\\]/, "\\$&");
  });
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return /^(?!)/;
  }
};

interface Workspace {
  readonly dir: string;
  /** Its `config.yaml`, when Maestro has to read it: it orders the flows, or it is broken. */
  readonly config: string | null;
  readonly includes: (rel: string, flow: Flow) => boolean;
}

/** The outermost `.maestro` folder that holds `rel`. */
const workspaceDir = (rel: string): string | null => rel.match(/^(?:.*?\/)?\.maestro(?=\/)/)?.[0] ?? null;

/** The flows Maestro itself picks when it is given the folder: by `flows` patterns, then by tags. */
const readWorkspace = (rootDir: string, dir: string): Workspace => {
  const file = ["config.yaml", "config.yml"].map((f) => `${dir}/${f}`).find((f) => Fs.existsSync(Path.join(rootDir, f)));
  let config: Record<string, unknown> = {};
  let broken = false;
  if (file) {
    try {
      const parsed: unknown = Bun.YAML.parse(read(Path.join(rootDir, file)) ?? "");
      if (isRecord(parsed)) config = parsed;
    } catch {
      broken = true;
    }
  }
  const globs = config.flows == null ? ["*"] : strings(config.flows);
  const wanted = globs.filter((g) => !g.startsWith("!")).map(javaGlob);
  const unwanted = globs.filter((g) => g.startsWith("!")).map((g) => javaGlob(g.slice(1)));
  const includeTags = strings(config.includeTags);
  const excludeTags = strings(config.excludeTags);
  const ordered = isRecord(config.executionOrder) && strings(config.executionOrder.flowsOrder).length > 0;
  return {
    dir,
    config: file && (ordered || broken) ? file : null,
    includes: (rel, flow) => {
      const inside = rel.slice(dir.length + 1);
      return (
        wanted.some((g) => g.test(inside)) &&
        !unwanted.some((g) => g.test(inside)) &&
        (includeTags.length === 0 || flow.tags.some((t) => includeTags.includes(t))) &&
        !flow.tags.some((t) => excludeTags.includes(t))
      );
    },
  };
};

export interface MaestroFlows {
  readonly web: Array<string>;
  /** How many flows need a phone, and so are not run. */
  readonly mobile: number;
  /** `executionOrder` makes flows build on each other, so they stay in one shard. */
  readonly ordered: boolean;
}

/** The flows of every `.maestro` folder. A flow in a subfolder is a test only if `flows` in `config.yaml` says so. */
export const discoverMaestroFlows = (rootDir: string, allFiles: ReadonlyArray<string>): MaestroFlows => {
  const workspaces = new Map<string, Workspace>();
  const web: Array<string> = [];
  let mobile = 0;
  let ordered = false;
  for (const rel of allFiles) {
    const dir = /\.ya?ml$/.test(rel) && !/(?:^|\/)config\.ya?ml$/.test(rel) ? workspaceDir(rel) : null;
    if (dir === null) continue;
    const flow = readFlow(rootDir, rel);
    if (!flow) continue;
    const workspace = workspaces.get(dir) ?? readWorkspace(rootDir, dir);
    workspaces.set(dir, workspace);
    if (!workspace.includes(rel, flow)) continue;
    if (flow.platform === "mobile") mobile++;
    else {
      web.push(rel);
      ordered ||= workspace.config !== null;
    }
  }
  return { web, mobile, ordered };
};

const NO_MATCH = "[testfaf] no Maestro flow matches the filter";

export const maestroMatchedNothing = (output: string): boolean => output.includes(NO_MATCH);

/**
 * Runs flows and prints Maestro's JUnit report last on stdout. Maestro keeps sessions, logs and
 * screenshots in `~/.maestro`; each shard gets its own home there, so shards never share them.
 *
 * That home is in /tmp, not the shard's own TMPDIR, because Chrome puts a socket in its profile
 * and a socket's path may not be longer than about 100 characters.
 *
 * chromedriver starts Chrome in a process group of its own, which a timeout does not reach, so a
 * watchdog outside the shard's group stops the browser once the shard is gone.
 */
const SCRIPT = `command -v maestro >/dev/null 2>&1 || { echo "[testfaf] maestro not found: install it to run these tests" >&2; exit 127; }
d=$(mktemp -d /tmp/testfaf-maestro.XXXXXX) || exit 1
export TMPDIR="$d" MAESTRO_OPTS="\${MAESTRO_OPTS:-} -Duser.home=$d"
if command -v setsid >/dev/null 2>&1; then
  setsid sh -c 'while kill -0 "$1" 2>/dev/null; do sleep 1; done; pkill -KILL -f "user-data-dir=$2/"; rm -rf "$2"' sh $$ "$d" </dev/null >/dev/null 2>&1 &
fi
maestro --no-ansi test --headless --format junit --output "$d/report.xml" "$@"; code=$?
cat "$d/report.xml" 2>/dev/null
rm -rf "$d"
exit $code`;

/** Maestro has no name filter, so `filter` picks the flows whose name contains it. */
export const maestroCommand = (opts: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  readonly filter: string | undefined;
}): { cmd: ReadonlyArray<string>; env: Record<string, string> } => {
  const { rootDir, filter } = opts;
  const files =
    filter === undefined ? opts.files : opts.files.filter((f) => readFlow(rootDir, f)?.name.includes(filter));
  if (files.length === 0) return { cmd: ["sh", "-c", `echo "${NO_MATCH}" >&2; exit 5`], env: {} };
  // Maestro takes one config per run: the order in a second `.maestro` folder is not applied.
  const config = [...new Set(files.map(workspaceDir))]
    .flatMap((dir) => (dir === null ? [] : [readWorkspace(rootDir, dir).config]))
    .find((c) => c !== null);
  return {
    cmd: ["sh", "-c", SCRIPT, "sh", ...(config ? ["--config", config] : []), ...files],
    env: { MAESTRO_CLI_NO_ANALYTICS: "1", MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: "true", MAESTRO_DISABLE_UPDATE_CHECK: "true" },
  };
};

/** Counts from the lines Maestro prints for each flow, e.g. "[Passed] Checkout (3s)". */
export const parseMaestroCounts = (output: string, exitCode: number) => {
  const count = (word: string) => output.match(new RegExp(`^\\[${word}\\] `, "gm"))?.length ?? 0;
  return { passed: count("Passed"), failed: count("Failed") || (exitCode === 0 ? 0 : 1), skipped: 0 };
};
