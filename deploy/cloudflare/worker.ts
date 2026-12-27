/**
 * testfaf on Cloudflare Containers, via the native Durable Object container API
 * (`extends DurableObject` + `this.ctx.container`). It does not use the legacy
 * `Container` / `Sandbox` base classes, whose maintenance ends 2026-12-31.
 *
 * Routes (/v0/exec needs `Authorization: Bearer $SANDBOX_TOKEN`):
 *   GET  /health
 *   POST /v0/exec   run one shard: { shardId?, slot?, cmd[], env?, timeoutMs?, files?[] }
 *
 * Deploy (without a token, wrangler stops and a running Worker answers 503):
 *   cd deploy/cloudflare && bun install
 *   echo "SANDBOX_TOKEN=$(openssl rand -hex 32)" > .dev.vars    # git ignores it
 *   CLOUDFLARE_ACCOUNT_ID=... bun run deploy --secrets-file .dev.vars
 * Give testfaf the same token as TESTFAF_CF_SANDBOX_TOKEN.
 */
import { DurableObject } from "cloudflare:workers";
import { createHash, timingSafeEqual } from "node:crypto";

const INACTIVITY_TIMEOUT_MS = 20 * 60 * 1000;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const DEFAULT_TIMEOUT_MS = 60_000;
/** The same as testfaf's own limit for `timeoutMs`. */
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** A Durable Object call takes 32 MiB at most. */
const MAX_BODY_BYTES = 31 * 1024 * 1024;
/** Linux takes 128 KiB per argument and about 2 MiB for all of them. */
const MAX_ARG_BYTES = 128 * 1024 - 1;
const MAX_ARGS_BYTES = 1024 * 1024;
/** Kept of stdout and of stderr. The rest is read and dropped. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Slots above this one get a container of their own, like runs without a slot. */
const MAX_WARM_SLOT = 1023;
/** How long a run waits for a busy slot before it gets a container of its own. */
const SLOT_WAIT_MS = 5000;
const SHARD_PATH =
  "/usr/local/go/bin:/usr/local/cargo/bin:/usr/local/zig:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
type Instance = "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
const INSTANCES = new Set<string>(["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"]);

interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>;
  SANDBOX_TOKEN?: string;
  /** "on" (default) or "off". Tests need it to download Go, Cargo and Maven dependencies. */
  SANDBOX_INTERNET?: string;
}

interface ExecPayload {
  shardId?: string;
  slot?: number;
  instance?: string;
  /** Container image key from wrangler.jsonc ("sandbox" = all toolchains, "bun" = small). */
  image?: string;
  cmd: Array<string>;
  env?: Record<string, string>;
  timeoutMs?: number;
  files?: Array<{ path: string; contentBase64: string }>;
}

interface ShardResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const encoder = new TextEncoder();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Part of a slot's name too, since a running container keeps the setting it started with. */
const internetOn = (env: Env): boolean => (env.SANDBOX_INTERNET ?? "on") === "on";

/** Unpacks the `path<TAB>base64` lines on stdin into the current folder. */
const STAGE_SCRIPT = `
while IFS=$'\\t' read -r p b; do
  p="./$p"
  mkdir -p "\${p%/*}" && printf %s "$b" | base64 -d > "$p" || exit 98
done`;

/**
 * Runs one shard: $1 = timeout in seconds, $2 = STAGE_SCRIPT, then NAME=value pairs and the command.
 * Values only ever arrive as arguments, never inside the script text.
 *
 * This script runs as root. Everything it runs for a shard is the user "shard", so the next run
 * can stop and delete all that is left. Package caches in its home stay, to keep a slot warm.
 */
const SHARD_SCRIPT = `
secs=$1 stage=$2; shift 2
id -u shard > /dev/null 2>&1 || { echo "[testfaf] this image has no user 'shard': push the images again with push-image.sh" >&2; exit 97; }
drop="setpriv --reuid=shard --regid=shard --clear-groups --no-new-privs"
stop_all() { $drop bash -c 'kill -KILL -1' 2> /dev/null; }
stop_all
h=/home/shard
# A run owns both folders, so it can lock the next one out.
chmod 755 /workspace $h
find /workspace /tmp /var/tmp /dev/shm -mindepth 1 -maxdepth 1 -user shard -exec rm -rf -- {} +
find $h -mindepth 1 -type d '(' -path $h/.cache -o -path $h/.m2/repository -o -path $h/go/pkg -o -path $h/.rustup \\
  -o -path $h/.cargo/registry -o -path $h/.cargo/git -o -path $h/.bun/install/cache -o -path $h/.npm \\
  -o -path $h/.gradle/caches ')' -prune -exec chmod u+rwx -- {} + -o ! -type d -exec rm -f -- {} + \\
  -o -exec chmod u+rwx -- {} + -print0 | sort -rz | xargs -0r rmdir -- 2> /dev/null
$drop mkdir /workspace/shard && cd /workspace/shard || exit 97
$drop bash -c "$stage" || exit 98
SECONDS=0
timeout -k 5 "$secs" $drop env HOME=$h USER=shard "$@" < /dev/null
code=$?
# timeout reports 137, not 124, when the command ignored the first signal.
if [ $code = 137 ] && [ $SECONDS -ge "$secs" ]; then code=124; fi
stop_all
exit $code`;

/** Returns what is wrong with the payload, or null. */
const payloadError = (p: unknown): string | null => {
  if (!isObject(p)) return "the body must be a JSON object";
  const { cmd, env, files, shardId, slot, instance, image, timeoutMs } = p;
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((a) => typeof a === "string")) {
    return "`cmd` must be a non-empty string array";
  }
  if (cmd[0].includes("=")) return "`cmd` must start with a program: use `env` for variables";
  if (env !== undefined && !isObject(env)) return "`env` must be an object of strings";
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!ENV_NAME.test(k) || typeof v !== "string") return `\`env\` has a bad name or value: ${k.slice(0, 100)}`;
  }
  let argsBytes = 0;
  for (const arg of [...(cmd as Array<string>), ...Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`)]) {
    const bytes = encoder.encode(arg).length;
    argsBytes += bytes;
    if (arg.includes("\0")) return "`cmd` and `env` must not contain NUL";
    if (bytes > MAX_ARG_BYTES || argsBytes > MAX_ARGS_BYTES) return "`cmd` and `env` are too large";
  }
  if (
    timeoutMs !== undefined &&
    !(typeof timeoutMs === "number" && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)
  ) {
    return `\`timeoutMs\` must be above 0 and at most ${MAX_TIMEOUT_MS}`;
  }
  if (shardId !== undefined && !(typeof shardId === "string" && NAME.test(shardId))) return "bad `shardId`";
  if (slot !== undefined && !(Number.isSafeInteger(slot) && (slot as number) >= 0)) {
    return "`slot` must be a whole number, 0 or more";
  }
  if (instance !== undefined && !INSTANCES.has(instance as string)) return "bad `instance`";
  if (image !== undefined && !(typeof image === "string" && NAME.test(image))) return "bad `image`";
  if (files !== undefined && !Array.isArray(files)) return "`files` must be an array";
  for (const f of files ?? []) {
    if (!isObject(f) || typeof f.path !== "string" || typeof f.contentBase64 !== "string") {
      return "each file needs a string `path` and `contentBase64`";
    }
    // Tab and newline separate the manifest, and bash drops NUL. Empty segments cover absolute paths.
    if (/[\t\n\0]/.test(f.path) || f.path.split("/").some((s) => s === "" || s === "." || s === "..")) {
      return `bad file path: ${JSON.stringify(f.path.slice(0, 200))}`;
    }
    if (!BASE64.test(f.contentBase64) || f.contentBase64.length % 4 !== 0) return `bad base64 for ${JSON.stringify(f.path.slice(0, 200))}`;
  }
  return null;
};

/** Reads a stream to its end, but keeps only the first `max` bytes. */
const readCapped = async (stream: ReadableStream | null, max: number): Promise<{ text: string; cut: boolean }> => {
  const decoder = new TextDecoder();
  let text = "";
  let left = max;
  let cut = false;
  for await (const chunk of (stream ?? []) as AsyncIterable<Uint8Array>) {
    if (chunk.length > left) cut = true;
    if (left > 0) text += decoder.decode(chunk.subarray(0, left), { stream: true });
    left = Math.max(0, left - chunk.length);
  }
  return { text: text + decoder.decode(), cut };
};

export class Sandbox extends DurableObject<Env> {
  private instance: Instance = "standard-4";
  private image: string = "sandbox";
  /** Settles when every run that asked for this container before has finished. */
  private lastRun: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The inactivity timeout is per Durable Object instance and is not inherited:
    // re-arm it whenever this object wakes up, or a warm container gets stopped.
    const c = ctx.container;
    if (c?.running) {
      void ctx.blockConcurrencyWhile(() => c.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  private async ensureRunning(): Promise<Container> {
    const c = this.ctx.container;
    if (!c) throw new Error("Container attachment is unavailable");
    if (!c.running) {
      const image = c.images[this.image] ?? c.images.sandbox;
      c.start({ image, instance: this.instance, enableInternet: internetOn(this.env) });
      await c.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    }
    return c;
  }

  /**
   * Runs one shard at a time, since runs share the container's folders and processes.
   * Returns null if the container stays busy for `maxWaitMs`.
   */
  async runShard(payload: ExecPayload, maxWaitMs?: number): Promise<ShardResult | null> {
    const before = this.lastRun;
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    this.lastRun = before.then(() => mine);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const free = before.then(() => true);
      const waited = new Promise<boolean>((resolve) => {
        if (maxWaitMs !== undefined) timer = setTimeout(() => resolve(false), maxWaitMs);
      });
      if (!(await Promise.race([free, waited]))) return null;
      return await this.exec(payload);
    } finally {
      clearTimeout(timer);
      done();
    }
  }

  /** For a run without a slot, or whose slot was busy: nothing will use this container again, so stop paying for it. */
  async runOnce(payload: ExecPayload): Promise<ShardResult | null> {
    try {
      return await this.runShard(payload);
    } finally {
      await this.ctx.container?.destroy().catch(() => undefined);
    }
  }

  /** One container exec per shard: files arrive on stdin, then the test command runs. */
  private async exec(payload: ExecPayload): Promise<ShardResult> {
    const startedAt = Date.now();
    if (payload.instance) this.instance = payload.instance as Instance;
    if (payload.image) this.image = payload.image;
    try {
      const c = await this.ensureRunning();
      const manifest = (payload.files ?? []).map((f) => `${f.path}\t${f.contentBase64}\n`).join("");
      const secs = Math.ceil((payload.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000);
      const vars = Object.entries(payload.env ?? {}).map(([k, v]) => `${k}=${v}`);
      const p = await c.exec(
        ["/bin/bash", "-c", SHARD_SCRIPT, "shard", String(secs), STAGE_SCRIPT, ...vars, ...payload.cmd],
        { cwd: "/", env: { PATH: SHARD_PATH }, stdin: new Blob([manifest]).stream() },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        readCapped(p.stdout, MAX_OUTPUT_BYTES),
        readCapped(p.stderr, MAX_OUTPUT_BYTES),
        p.exitCode,
      ]);
      const note = (name: string, cut: boolean) =>
        cut ? `\n[testfaf] ${name} was cut at ${MAX_OUTPUT_BYTES} bytes` : "";
      return {
        exitCode,
        stdout: stdout.text,
        stderr: stderr.text + note("stdout", stdout.cut) + note("stderr", stderr.cut),
        durationMs: Date.now() - startedAt,
        timedOut: exitCode === 124,
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
        timedOut: false,
      };
    }
  }
}

/** Compares hashes, so neither the length nor the content of the token shows in the timing. */
const sameSecret = (a: string, b: string): boolean => {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
};

/** Reads the JSON body: undefined if it is too large, null if it is not JSON. */
const readBody = async (request: Request): Promise<unknown> => {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return undefined;
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return new Response(new Blob(chunks)).json().catch(() => null);
};

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, backend: "cloudflare-containers" });
    }
    if (!env.SANDBOX_TOKEN) {
      return json({ error: "SANDBOX_TOKEN is not set. Run: npx wrangler secret put SANDBOX_TOKEN" }, 503);
    }
    if (!sameSecret(request.headers.get("authorization") ?? "", `Bearer ${env.SANDBOX_TOKEN}`)) {
      return json({ error: "Unauthorized" }, 401);
    }

    if (url.pathname === "/v0/exec" && request.method === "POST") {
      const body = await readBody(request);
      if (body === undefined) return json({ error: `the body is over ${MAX_BODY_BYTES} bytes` }, 413);
      const error = payloadError(body);
      if (error) return json({ error }, 400);
      const payload = body as ExecPayload;
      if (payload.slot === undefined || payload.slot > MAX_WARM_SLOT) {
        return json(await env.SANDBOX.getByName(`shard-${crypto.randomUUID()}`).runOnce(payload));
      }
      // A slot pins the shard to a warm container (one per slot + instance type).
      const pool = `pool-${payload.image ?? "sandbox"}-${payload.instance ?? "standard-4"}-${payload.slot}${internetOn(env) ? "" : "-offline"}`;
      const result = await env.SANDBOX.getByName(pool).runShard(payload, SLOT_WAIT_MS);
      return json(result ?? (await env.SANDBOX.getByName(`shard-${crypto.randomUUID()}`).runOnce(payload)));
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
