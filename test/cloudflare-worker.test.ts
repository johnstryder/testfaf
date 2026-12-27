// Drives the real deploy/cloudflare Worker and Durable Object. Only the container is a stand-in:
// it runs the Worker's own bash script on this machine, with its folders moved to a temp folder.
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { executeInCloudflareSandbox } from "../src/sandbox/cloudflare.ts";

const DEPLOY = Path.resolve(import.meta.dir, "../deploy/cloudflare");
const TOKEN = "test-token";
const realSetTimeout = globalThis.setTimeout;
const b64 = (s: string) => Buffer.from(s).toString("base64");

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
// Not a literal path: the Worker has its own types, which clash with Bun's.
const workerPath = Path.join(DEPLOY, "worker.ts");
const { default: worker, Sandbox } = await import(workerPath);

const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "cf-worker-"));
afterAll(() => Fs.rmSync(root, { recursive: true, force: true }));

/** Commands the script needs the user "shard" for, limited to one container's folder ($BOX) and processes. */
const FAKE_BIN = Path.join(root, "bin");
const fakeBin = (name: string, script: string) =>
  Fs.writeFileSync(Path.join(FAKE_BIN, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
Fs.mkdirSync(FAKE_BIN);
fakeBin("id", `[ "$*" = "-u shard" ] && echo 1000 || exec /usr/bin/id "$@"`);
fakeBin(
  "setpriv",
  `while [[ "$1" == --* ]]; do shift; done
if [ "$*" = "bash -c kill -KILL -1" ]; then
  for e in $(grep -lsz "^CF_TEST_SHARD=$BOX$" /proc/[0-9]*/environ); do
    pid=\${e//[^0-9]/}
    [ "$pid" = $$ ] || kill -KILL "$pid" 2> /dev/null
  done
  exit 0
fi
export CF_TEST_SHARD=$BOX
exec "$@"`,
);
fakeBin(
  "find",
  `args=()
for a in "$@"; do
  [[ "$a" == /* && "$a" != "$BOX"/* ]] && { echo "refusing $a" >&2; exit 1; }
  [ "$a" = shard ] && a=$(/usr/bin/id -un)
  args+=("$a")
done
exec /usr/bin/find "\${args[@]}"`,
);

const FOLDERS = ["workspace", "tmp", "var/tmp", "dev/shm", "home/shard", "opt/testfaf"];
const makeBox = (box: string) => {
  for (const d of FOLDERS) {
    Fs.rmSync(Path.join(box, d), { recursive: true, force: true });
    Fs.mkdirSync(Path.join(box, d), { recursive: true });
  }
};
const moved = (text: string, box: string) =>
  text
    .split(root) // Paths the tests put in the temp folder themselves stay.
    .map((t) => t.replace(/(?<![\w.])\/(workspace|tmp|var\/tmp|dev\/shm|home\/shard|opt)\b/g, `${box}/$1`))
    .join(root);

interface Started {
  readonly enableInternet?: boolean;
}

const makeContainer = (box: string) => ({
  running: false,
  started: null as Started | null,
  destroyed: false,
  images: { sandbox: "img", bun: "img" },
  start(options: Started) {
    this.running = true;
    this.started = options;
  },
  async setInactivityTimeout() {},
  async destroy() {
    this.destroyed = true;
    this.running = false;
  },
  async exec(cmd: Array<string>, options: { cwd?: string; env?: Record<string, string>; stdin?: ReadableStream }) {
    // The script text moves to the temp folder; the values after it stay as the Worker sent them.
    const argv = cmd.map((a, i) => (i <= 2 ? moved(a, box) : a));
    const proc = Bun.spawn(argv, {
      cwd: options.cwd === "/" ? box : moved(options.cwd ?? box, box),
      env: { PATH: `${FAKE_BIN}:${process.env.PATH}`, BOX: box },
      stdin: options.stdin ? await new Response(options.stdin).blob() : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdout: proc.stdout,
      stderr: proc.stderr,
      exitCode: proc.exited,
      async output() {
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).arrayBuffer(),
          new Response(proc.stderr).arrayBuffer(),
        ]);
        return { stdout, stderr, exitCode: await proc.exited };
      },
    };
  },
});

let containers: Map<string, ReturnType<typeof makeContainer>>;
let env: Record<string, unknown>;

beforeEach(() => {
  makeBox(root);
  containers = new Map();
  const objects = new Map<string, unknown>();
  env = {
    SANDBOX_TOKEN: TOKEN,
    SANDBOX: {
      getByName(name: string) {
        if (!objects.has(name)) {
          // The first container is the one the tests look into.
          const box = containers.size === 0 ? root : Fs.mkdtempSync(Path.join(root, "box-"));
          makeBox(box);
          const container = makeContainer(box);
          containers.set(name, container);
          objects.set(name, new Sandbox({ container, blockConcurrencyWhile: (f: () => unknown) => f() }, env));
        }
        return objects.get(name);
      },
    },
  };
});

const post = (path: string, body: unknown, token: string | null = TOKEN): Promise<Response> =>
  worker.fetch(
    new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  );

interface Shard {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
const run = async (body: Record<string, unknown>): Promise<Shard> => {
  const res = await post("/v0/exec", body);
  expect(res.status).toBe(200);
  return (await res.json()) as Shard;
};
const sh = (script: string, more: Record<string, unknown> = {}) => run({ slot: 0, cmd: ["bash", "-c", script], ...more });

describe("token", () => {
  test("no SANDBOX_TOKEN means no access, not open access", async () => {
    delete env.SANDBOX_TOKEN;
    const res = await post("/v0/exec", { cmd: ["true"] }, null);
    expect(res.status).toBe(503);
    expect(containers.size).toBe(0);
  });

  test("only the right token gets in, and it is not compared with ===", async () => {
    for (const bad of [null, "", "test-toke", "test-tokem", "test-token2"]) {
      expect((await post("/v0/exec", { cmd: ["true"] }, bad)).status).toBe(401);
    }
    expect((await post("/v0/exec", { cmd: ["true"] })).status).toBe(200);
    const source = Fs.readFileSync(workerPath, "utf8");
    expect(source).toContain("timingSafeEqual(");
    expect(source).not.toMatch(/[!=]==? `Bearer/);
  });
});

describe("shell injection", () => {
  test("/v0/bench cannot run a command hidden in its options", async () => {
    const pwned = Path.join(root, "pwned");
    for (const body of [
      { runId: "a", only: `x; touch ${pwned}; ` },
      { runId: "b", files: `1; touch ${pwned}; ` },
      { runId: "c", shards: `1; touch ${pwned}; ` },
    ]) {
      expect((await post("/v0/bench", body)).status).toBe(404);
    }
    expect(Fs.existsSync(pwned)).toBe(false);
  });

  test("cmd and env values reach the test command unchanged", async () => {
    const nasty = `'; touch ${root}/pwned; echo $(id) \`id\` "\n\\ %s`;
    const r = await run({ slot: 0, cmd: ["bash", "-c", 'printf "%s|%s" "$1" "$V"', "x", nasty], env: { V: nasty } });
    expect(r.stdout).toBe(`${nasty}|${nasty}`);
    expect(Fs.existsSync(Path.join(root, "pwned"))).toBe(false);
  });
});

describe("files", () => {
  test("base64 with a newline and a tab cannot write a second file", async () => {
    const target = Path.join(root, "outside");
    const contentBase64 = `${b64("ok")}\n../../outside\t${b64("pwned")}`;
    const res = await post("/v0/exec", { slot: 0, cmd: ["true"], files: [{ path: "a.txt", contentBase64 }] });
    expect(res.status).toBe(400);
    expect(Fs.existsSync(target)).toBe(false);
  });

  test("names with .. in them work", async () => {
    const files = ["fix..data.ts", "a/..b/c...txt", "-x/-y", "back\\slash", "a b"].map((path) => ({
      path,
      contentBase64: b64(path),
    }));
    const r = await sh('for f in "fix..data.ts" "a/..b/c...txt" "-x/-y" "back\\slash" "a b"; do cat "./$f"; echo; done', { files });
    expect(r.stdout.trimEnd().split("\n")).toEqual(files.map((f) => f.path));
  });

  test("incomplete base64 is refused before a container starts", async () => {
    const res = await post("/v0/exec", { cmd: ["true"], files: [{ path: "a", contentBase64: "A" }] });
    expect([res.status, containers.size]).toEqual([400, 0]);
  });

  test("paths that leave the folder are refused", async () => {
    for (const path of ["../a", "a/../../b", "/etc/x", "..", "a/./b", "", "a\tb", "a\nb", ".\0./a"]) {
      const res = await post("/v0/exec", { slot: 0, cmd: ["true"], files: [{ path, contentBase64: "" }] });
      expect([path, res.status]).toEqual([path, 400]);
    }
  });
});

describe("warm slots", () => {
  test("two runs on one slot take turns", async () => {
    const script = (v: string) => `echo ${v} > f; sleep 0.3; cat f`;
    const [a, b] = await Promise.all([sh(script("a")), sh(script("b"))]);
    expect([a.stdout, b.stdout]).toEqual(["a\n", "b\n"]);
    expect([...containers.keys()]).toEqual(["pool-sandbox-standard-4-0"]);
  });

  test("a run whose slot stays busy gets its own container, which is stopped afterwards", async () => {
    // The Worker waits 5 s for the slot; 0.3 s here.
    const wait = spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms: number) =>
      realSetTimeout(f, ms === 5000 ? 300 : ms)) as typeof setTimeout);
    const slow = sh("sleep 2; echo slow");
    const fast = await sh("echo fast").finally(() => wait.mockRestore());
    expect(fast.stdout).toBe("fast\n");
    expect((await slow).stdout).toBe("slow\n");
    const [pool, own] = [...containers.values()];
    expect([containers.size, pool?.destroyed, own?.destroyed]).toEqual([2, false, true]);
  });

  test("files and processes of a run are gone in the next one, package caches stay", async () => {
    const tmp = Path.join(root, "tmp");
    const home = Path.join(root, "home/shard");
    const marker = Path.join(root, "still-alive");
    await sh(
      `echo x > ${tmp}/leak; mkdir -p ${tmp}/dir ${home}/out/sub ${home}/.cache/go ${home}/.cargo/registry; echo x > ${home}/.bashrc
       echo x > ${home}/.cargo/config.toml; echo x > ${home}/.cache/go/keep; echo x > ${home}/.cargo/registry/keep
       (sleep 1; touch ${marker}) > /dev/null 2>&1 & disown`,
    );
    const r = await sh(`ls -A ${tmp}; cd ${home}; find . | sort`);
    expect(r.stdout).toBe(
      [".", "./.cache", "./.cache/go", "./.cache/go/keep", "./.cargo", "./.cargo/registry", "./.cargo/registry/keep", ""].join("\n"),
    );
    await Bun.sleep(1200);
    expect(Fs.existsSync(marker)).toBe(false);
  });

  test("a run cannot lock the next one out of its folders", async () => {
    await sh(`chmod 000 ${root}/workspace ${root}/home/shard`);
    expect((await sh("echo ok > $HOME/f && cat $HOME/f")).stdout).toBe("ok\n");
    await sh("mkdir $HOME/.cache; chmod 000 $HOME/.cache; echo x > $HOME/.npm");
    expect((await sh("mkdir $HOME/.cache/go $HOME/.npm && echo ok")).stdout).toBe("ok\n");
  });

  test("runs without a slot never share a container, which is stopped afterwards", async () => {
    for (let i = 0; i < 2; i++) await run({ shardId: "same", cmd: ["true"] });
    expect([...containers.values()].map((c) => c.destroyed)).toEqual([true, true]);
  });

  test("a leftover process that holds stdout does not hang the run", async () => {
    const startedAt = Date.now();
    const r = await sh("sleep 4 & echo done");
    expect(r.stdout).toBe("done\n");
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });
});

test("a command that ignores the timeout signal is killed and reported as timed out", async () => {
  const startedAt = Date.now();
  const r = await sh('trap "" TERM; for i in $(seq 100); do sleep 0.1; done', { timeoutMs: 1000 });
  expect([r.exitCode, r.timedOut]).toEqual([124, true]);
  expect(Date.now() - startedAt).toBeLessThan(9000);
}, 15_000);

test("output is cut, not collected without end", async () => {
  const r = await sh("head -c 9000000 /dev/zero | tr '\\0' x; exit 3");
  expect(r.exitCode).toBe(3);
  expect(r.stdout.length).toBe(4 * 1024 * 1024);
  expect(r.stderr).toContain("stdout was cut");
});

test("internet access can be turned off", async () => {
  await sh("true");
  env.SANDBOX_INTERNET = "off"; // The first container is still warm, with internet access.
  await sh("true");
  expect([...containers.values()].map((c) => c.started?.enableInternet)).toEqual([true, false]);
});

test("bad payloads are refused before a container starts", async () => {
  const bad: Array<Record<string, unknown> | string> = [
    "not json",
    "null",
    { cmd: [] },
    { cmd: ["echo", 1] },
    { cmd: ["A=1", "echo"] },
    { cmd: ["a\0b"] },
    { cmd: ["x".repeat(200_000)] },
    { cmd: Array(20).fill("x".repeat(100_000)) },
    { cmd: ["true"], timeoutMs: 0 },
    { cmd: ["true"], timeoutMs: -1 },
    { cmd: ["true"], timeoutMs: "1; id" },
    { cmd: ["true"], timeoutMs: null },
    { cmd: ["true"], timeoutMs: 1e12 },
    { cmd: ["true"], shardId: "a b" },
    { cmd: ["true"], shardId: 5 },
    { cmd: ["true"], slot: 1.5 },
    { cmd: ["true"], slot: 1e9 },
    { cmd: ["true"], instance: "huge" },
    { cmd: ["true"], image: "../x" },
    { cmd: ["true"], env: { "A;id": "1" } },
    { cmd: ["true"], env: { A: 1 } },
    { cmd: ["true"], files: "x" },
    { cmd: ["true"], files: [null] },
    { cmd: ["true"], files: [{ path: "a" }] },
  ];
  const accepted: Array<unknown> = [];
  for (const body of bad) {
    if ((await post("/v0/exec", body)).status !== 400) accepted.push(JSON.stringify(body).slice(0, 80));
  }
  expect(accepted).toEqual([]);
  const big = JSON.stringify({ cmd: ["true"], files: [{ path: "a", contentBase64: "A".repeat(32 * 1024 * 1024) }] });
  expect((await post("/v0/exec", big)).status).toBe(413);
  expect(containers.size).toBe(0);
});

describe("deploy files", () => {
  const read = (name: string) => Fs.readFileSync(Path.join(DEPLOY, name), "utf8");

  test("no Cloudflare account ID is committed", () => {
    for (const name of Fs.readdirSync(DEPLOY)) {
      if (!Fs.statSync(Path.join(DEPLOY, name)).isFile() || name.startsWith(".dev.vars")) continue;
      // Exactly 32 hex characters. Longer runs are SHA-256 digests.
      expect([name, read(name).match(/(?<![0-9a-z])[0-9a-f]{32}(?![0-9a-z])/gi)]).toEqual([name, null]);
    }
    const accounts = [...read("wrangler.jsonc").matchAll(/registry\.cloudflare\.com\/([^/"]+)\//g)].map((m) => m[1]);
    expect(accounts).toEqual(["YOUR_CLOUDFLARE_ACCOUNT_ID", "YOUR_CLOUDFLARE_ACCOUNT_ID"]);
  });

  test("the token is listed as required, so that wrangler stops without it", () => {
    expect(read("wrangler.jsonc")).toMatch(/"secrets": \{ "required": \["SANDBOX_TOKEN"\] \}/);
  });

  test("images are pinned by digest, downloads by checksum", () => {
    for (const name of ["Dockerfile", "Dockerfile.bun"]) {
      const text = read(name);
      const images = [...text.matchAll(/^(?:FROM|ARG SANDBOX_TOOLS_IMAGE=)\s*([^\s$]+)/gm)].map((m) => m[1]);
      expect(images.length).toBe(2);
      for (const image of images) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
      expect(text).not.toMatch(/curl[^\n;]*\|\s*(?:ba|z)?(?:sh|tar)\b|@latest|\/latest\//);
      expect(text).toContain("useradd --create-home --shell /bin/bash shard");
    }
  });

  test("push-image.sh fills in the account ID and digest, and leaves no temp files", () => {
    for (const pushFails of [false, true]) {
      const dir = Fs.mkdtempSync(Path.join(root, "push-"));
      const bin = Path.join(dir, "bin");
      const tmp = Path.join(dir, "tmp");
      for (const d of [bin, tmp]) Fs.mkdirSync(d);
      for (const f of ["push-image.sh", "wrangler.jsonc"]) Fs.copyFileSync(Path.join(DEPLOY, f), Path.join(dir, f));
      const digest = `sha256:${"ab".repeat(32)}`;
      Fs.writeFileSync(Path.join(bin, "npx"), "#!/bin/sh\necho password\n", { mode: 0o755 });
      Fs.writeFileSync(
        Path.join(bin, "podman"),
        `#!/bin/bash\n[ "$1" = login ] && { cat > /dev/null; exit 0; }\n[ "$1" = push ] || exit 0\n${pushFails ? "exit 1" : `echo -n ${digest} > "$5"`}\n`,
        { mode: 0o755 },
      );
      const account = "0123456789abcdef".repeat(2);
      const r = Bun.spawnSync(["bash", Path.join(dir, "push-image.sh"), "bun"], {
        env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, CLOUDFLARE_ACCOUNT_ID: account },
      });
      expect(r.exitCode === 0).toBe(!pushFails);
      const image = `registry.cloudflare.com/${account}/testfaf-bun@${digest}`;
      expect(Fs.readFileSync(Path.join(dir, "wrangler.jsonc"), "utf8").includes(image)).toBe(!pushFails);
      expect(Fs.readdirSync(tmp)).toEqual([]);
    }
  });
});

describe("client", () => {
  const send = (cloudflareSandboxUrl: string, shardIndex = 0) =>
    executeInCloudflareSandbox(
      { cloudflareSandboxUrl, cloudflareSandboxToken: TOKEN, cloudflareInstance: "lite", cloudflareImage: "bun" } as never,
      { rootDir: Path.join(root, "opt"), cmd: ["true"], env: {}, isolation: "cloudflare", timeoutMs: 5000, shardIndex },
    );

  test("a shard past the last slot still runs", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => worker.fetch(new Request(url, init), env)) as unknown as typeof fetch;
    try {
      for (const i of [1023, 1024]) expect((await send("https://worker.example", i)).exitCode).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect([...containers.keys()].map((k) => k.split("-")[0])).toEqual(["pool", "shard"]);
  });

  test("does not send the token or the code over plain http", async () => {
    const realFetch = globalThis.fetch;
    const sent: Array<string> = [];
    globalThis.fetch = (async (url: string) => {
      sent.push(url);
      return Response.json({ exitCode: 0 });
    }) as unknown as typeof fetch;
    try {
      for (const url of ["http://worker.example", "http://localhost.example", "http://127.0.0.1.example", "ftp://localhost"]) {
        await send(url).then(
          () => sent.push("accepted"),
          (e) => expect(String(e)).toContain("https://"),
        );
      }
      expect(sent).toEqual([]);
      await send("https://worker.example/");
      await send("http://localhost:8787");
      expect(sent).toEqual(["https://worker.example/v0/exec", "http://localhost:8787/v0/exec"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("stops reading a response that is too large, and does not follow redirects", async () => {
    let sentBytes = 0;
    let redirected = false;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/moved")) return Response.redirect("/other", 307);
        if (path === "/other") {
          redirected = true;
          return Response.json({ exitCode: 0 });
        }
        if (path.startsWith("/empty")) return Response.json({});
        const chunk = new Uint8Array(1024 * 1024).fill(32);
        return new Response(
          new ReadableStream({
            pull(c) {
              if (sentBytes >= 100 * chunk.length) {
                c.enqueue(new TextEncoder().encode('{"exitCode":0}'));
                c.close();
                return;
              }
              sentBytes += chunk.length;
              c.enqueue(chunk);
            },
          }),
        );
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      await expect(send(`${url}/big`)).rejects.toThrow("exceeded");
      await expect(send(`${url}/moved`)).rejects.toThrow();
      expect(redirected).toBe(false);
      await expect(send(`${url}/empty`)).rejects.toThrow("exit code");
    } finally {
      server.stop(true);
    }
  });
});
