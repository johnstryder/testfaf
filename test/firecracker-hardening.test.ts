import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { defaultTestfafConfig, isFirecrackerAvailable, type TestfafConfigData } from "../src/config.ts";
import * as Fc from "../src/sandbox/firecracker.ts";

const REPO = Path.resolve(import.meta.dir, "..");
const tmpDirs: Array<string> = [];
const makeTempDir = (): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-fc-"));
  tmpDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpDirs) Fs.rmSync(dir, { recursive: true, force: true });
});

const request = (
  files: Record<string, string>,
  cmd: Array<string>,
  timeoutMs = 10_000,
): Parameters<typeof Fc.executeInFirecrackerSnapshot>[1] => {
  const rootDir = makeTempDir();
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(rootDir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(rootDir, rel), text);
  }
  return { rootDir, cmd, env: {}, isolation: "firecracker", timeoutMs };
};

/** A stand-in `firecracker` that speaks its API and vsock sockets and logs what it is asked. */
const FAKE_FIRECRACKER = `
import * as Fs from "node:fs";
import * as Net from "node:net";
const dir = import.meta.dir;
const log = (e) => Fs.appendFileSync(dir + "/log", JSON.stringify(e) + "\\n");
const mode = JSON.parse(Fs.readFileSync(dir + "/mode.json", "utf-8"));
const args = process.argv.slice(2);
const stdout = process.platform === "linux" ? Fs.readlinkSync("/proc/self/fd/1") : "";
log({ args, stdout });
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const text = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s)]);
const listen = () => Net.createServer((sock) => {
  let greeted = false;
  let answered = false;
  sock.on("error", () => {});
  sock.on("data", (d) => {
    if (!greeted) { greeted = true; sock.write("OK 1024\\n"); return; }
    if (answered) return;
    answered = true;
    log({ request: d.subarray(0, 12).toString("hex") });
    if (mode.reply === "flood") sock.write(Buffer.concat([u32(0), u32(1), u32(16 << 20), Buffer.alloc(8 << 20)]));
    else if (mode.reply === "announce") sock.write(Buffer.concat([u32(0), u32(1), u32(0xfffffff0)]));
    else if (mode.reply === "guest-error") sock.write(Buffer.concat([u32(-1), u32(0), u32(0), text("disk full")]));
    else sock.write(Buffer.concat([u32(0), u32(1), text("fine"), text("")]));
  });
}).listen("vsock.sock");
Bun.serve({
  unix: args[args.indexOf("--api-sock") + 1],
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body = await req.json();
    log({ path });
    if (body.action_type === "InstanceStart") Fs.writeSync(1, mode.ready + "\\r\\n");
    if (path === "/snapshot/create") { Fs.writeFileSync(body.snapshot_path, ""); Fs.writeFileSync(body.mem_file_path, ""); await Bun.sleep(200); log({ path: "created" }); }
    if (path === "/snapshot/load") listen();
    return new Response(null, { status: 204 });
  },
});
`;

const fakeFirecracker = (opts: { version?: string; reply?: string; ready?: string } = {}) => {
  const dir = makeTempDir();
  const bin = Path.join(dir, "firecracker");
  const setVersion = (version: string) => {
    Fs.writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = --version ]; then echo '{"version":1}' >> '${dir}/log'; echo 'Firecracker v${version}'; exit 0; fi\nexec '${process.execPath}' '${dir}/fake.js' "$@"\n`,
      { mode: 0o755 },
    );
  };
  Fs.writeFileSync(Path.join(dir, "fake.js"), FAKE_FIRECRACKER);
  Fs.writeFileSync(Path.join(dir, "log"), "");
  Fs.writeFileSync(
    Path.join(dir, "mode.json"),
    JSON.stringify({ reply: opts.reply ?? "ok", ready: opts.ready ?? "TESTFAF_GUEST_READY v2" }),
  );
  Fs.writeFileSync(Path.join(dir, "vmlinux"), "kernel");
  Fs.writeFileSync(Path.join(dir, "rootfs.ext4"), "rootfs-1");
  setVersion(opts.version ?? "1.18.0");
  const cfg = defaultTestfafConfig({
    dataDir: Path.join(dir, "data"),
    firecrackerBin: bin,
    firecrackerKernelPath: Path.join(dir, "vmlinux"),
    firecrackerRootfsPath: Path.join(dir, "rootfs.ext4"),
  });
  const log = () =>
    Fs.readFileSync(Path.join(dir, "log"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) as Array<{
      args?: Array<string>;
      stdout?: string;
      path?: string;
      request?: string;
      version?: number;
    }>;
  const run = (timeoutMs?: number) =>
    Fc.executeInFirecrackerSnapshot(cfg, request({ "a.txt": "a" }, ["true"], timeoutMs));
  const snapshotsMade = () => log().filter((e) => e.path === "/snapshot/create").length;
  return { cfg, run, log, setVersion, snapshotsMade };
};

describe("Firecracker host side (no KVM needed)", () => {
  test("only versions with the GHSA-48ww-rqpp-2mgm fix are accepted", () => {
    const ok = ["1.16.2", "1.16.3", "1.17.0", "1.17.1", "1.18.0", "1.19.0", "2.0.0"];
    const bad = ["0.25.0", "1.15.1", "1.16.0", "1.16.1", "1.16.2-dev", "1.17.0-dev", "", "abc"];
    expect(ok.filter((v) => !Fc.isPatchedFirecracker(v))).toEqual([]);
    expect(bad.filter((v) => Fc.isPatchedFirecracker(v))).toEqual([]);
  });

  test("an old Firecracker is refused before anything is launched", async () => {
    const fake = fakeFirecracker({ version: "1.16.1" });
    await expect(fake.run()).rejects.toThrow(/1\.17\.0\+ is required.*GHSA-48ww-rqpp-2mgm.*reported 1\.16\.1/);
    expect(fake.log().some((e) => e.args)).toBe(false);
  });

  test("runs with seccomp on, no console pipe, and one version check per binary", async () => {
    const fake = fakeFirecracker();
    expect((await fake.run()).stdout).toBe("fine");
    expect((await fake.run()).stdout).toBe("fine");
    const launches = fake.log().filter((e) => e.args);
    expect(launches.length).toBe(3); // one template, two shards
    expect(launches.flatMap((e) => e.args!)).not.toContain("--no-seccomp");
    if (process.platform === "linux") {
      expect(launches.slice(1).map((e) => e.stdout)).toEqual(["/dev/null", "/dev/null"]);
    }
    expect(fake.log().filter((e) => e.version).length).toBe(1);
  });

  test("a new Firecracker version gets a new base snapshot", async () => {
    const fake = fakeFirecracker({ version: "1.18.0" });
    await fake.run();
    await fake.run();
    expect(fake.snapshotsMade()).toBe(1);
    fake.setVersion("1.19.0");
    await fake.run();
    expect(fake.snapshotsMade()).toBe(2);
  });

  test("a rebuilt rootfs gets a new base snapshot even with the same size and mtime", async () => {
    const fake = fakeFirecracker();
    const rootfs = fake.cfg.firecrackerRootfsPath;
    Fs.utimesSync(rootfs, 1_700_000_000, 1_700_000_000);
    await fake.run();
    Fs.writeFileSync(rootfs, "rootfs-2");
    Fs.utimesSync(rootfs, 1_700_000_000, 1_700_000_000);
    await fake.run();
    expect(fake.snapshotsMade()).toBe(2);
  });

  test("a snapshot is not used while it is still being written", async () => {
    const fake = fakeFirecracker();
    const first = Fc.ensureBaseFirecrackerSnapshot(fake.cfg);
    while (fake.snapshotsMade() === 0) await Bun.sleep(5);
    await Bun.sleep(50);
    // Another server on the same data folder does not know about the first one's work.
    const script = `import { ensureBaseFirecrackerSnapshot as make } from ${JSON.stringify(Path.join(REPO, "src/sandbox/firecracker.ts"))};
      await make(${JSON.stringify(fake.cfg)});
      process.exit((await Bun.file(${JSON.stringify(Path.join(Path.dirname(fake.cfg.firecrackerBin), "log"))}).text()).includes('"created"') ? 0 : 1);`;
    const other = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" });
    await Fc.ensureBaseFirecrackerSnapshot(fake.cfg);
    expect(fake.log().some((e) => e.path === "created")).toBe(true);
    const { snapshotDir } = await first;
    expect(await other.exited).toBe(0);
    expect(Fs.readdirSync(Path.dirname(snapshotDir))).toEqual([Path.basename(snapshotDir)]);
    expect(Fs.readdirSync(snapshotDir).sort()).toEqual(["mem.snap", "vmstate.snap"]);
  });

  test("a damaged snapshot is made again, and old leftovers are deleted", async () => {
    const fake = fakeFirecracker();
    const { snapshotDir, memPath } = await Fc.ensureBaseFirecrackerSnapshot(fake.cfg);
    Fs.rmSync(memPath);
    const leftover = Path.join(Path.dirname(snapshotDir), "new-killed");
    Fs.mkdirSync(leftover);
    Fs.utimesSync(leftover, 1_700_000_000, 1_700_000_000);
    await Fc.ensureBaseFirecrackerSnapshot(fake.cfg);
    expect(Fs.existsSync(memPath)).toBe(true);
    expect(Fs.existsSync(leftover)).toBe(false);
  });

  test("a rootfs with the old init is refused with the rebuild command", async () => {
    const fake = fakeFirecracker({ ready: "TESTFAF_GUEST_READY" });
    await expect(fake.run()).rejects.toThrow(/build-firecracker-rootfs\.sh/);
  });

  test("the request starts with the protocol word and the host's time", async () => {
    const fake = fakeFirecracker();
    await fake.run();
    const head = Buffer.from(fake.log().find((e) => e.request)!.request!, "hex");
    expect(head.readUInt32BE(0)).toBe(0x54464632);
    const sent = head.readUInt32BE(4) * 2 ** 32 + head.readUInt32BE(8);
    expect(Math.abs(Date.now() - sent)).toBeLessThan(5000);
  });

  test("a response over the cap is refused while it is still arriving", async () => {
    await expect(fakeFirecracker({ reply: "flood" }).run(500)).rejects.toThrow(/the limit is|sent more than/);
    await expect(fakeFirecracker({ reply: "announce" }).run(500)).rejects.toThrow(/the limit is/);
  }, 20_000);

  test("a guest that could not run the shard is an error, not a test result", async () => {
    await expect(fakeFirecracker({ reply: "guest-error" }).run()).rejects.toThrow(/could not run the shard: disk full/);
  });

  test("a timeout above 2^31 ms does not fire at once", async () => {
    expect((await fakeFirecracker().run(2 ** 31)).stdout).toBe("fine");
  });
});

describe("build-firecracker-rootfs.sh", () => {
  const runScript = (cachedTarball?: string) => {
    const root = makeTempDir();
    const shims = Path.join(root, "shims");
    const fcDir = Path.join(root, ".testfaf", "firecracker");
    for (const d of [shims, fcDir, Path.join(root, "scripts"), Path.join(root, "evil")]) {
      Fs.mkdirSync(d, { recursive: true });
    }
    Fs.copyFileSync(
      Path.join(REPO, "scripts", "build-firecracker-rootfs.sh"),
      Path.join(root, "scripts", "build.sh"),
    );
    // A well-formed tarball that is not Alpine's: only the hash can tell.
    Fs.writeFileSync(Path.join(root, "evil", "pwned"), "x");
    const tarball = Path.join(root, "evil.tar.gz");
    Bun.spawnSync(["tar", "-czf", tarball, "-C", Path.join(root, "evil"), "pwned"]);
    if (cachedTarball) Fs.copyFileSync(tarball, Path.join(fcDir, cachedTarball));
    Fs.writeFileSync(
      Path.join(shims, "curl"),
      `#!/bin/sh\nfor a; do out="$a"; done\ncp '${tarball}' "$out"\n`,
      { mode: 0o755 },
    );
    // First tool used after the tarball is unpacked.
    Fs.writeFileSync(Path.join(shims, "gcc"), `#!/bin/sh\ntouch '${root}/unpacked'\nexit 1\n`, { mode: 0o755 });
    const proc = Bun.spawnSync(["bash", Path.join(root, "scripts", "build.sh")], {
      env: { ...process.env, PATH: `${shims}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stderr: proc.stderr.toString(),
      unpacked: Fs.existsSync(Path.join(root, "unpacked")),
      left: Fs.readdirSync(fcDir).filter((f) => f.endsWith(".tar.gz")),
    };
  };
  const pinned = /ALPINE_VERSION="(.+)"/.exec(
    Fs.readFileSync(Path.join(REPO, "scripts", "build-firecracker-rootfs.sh"), "utf-8"),
  )?.[1];

  test("a download with the wrong SHA-256 stops the build", () => {
    const r = runScript();
    expect(r.unpacked).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("pinned SHA-256");
    expect(r.left).toEqual([]);
  });

  test("a cached tarball is checked too", () => {
    const r = runScript(`alpine-minirootfs-${pinned}-x86_64.tar.gz`);
    expect(r.unpacked).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.left).toEqual([]);
  });
});

const hasKvm = isFirecrackerAvailable(defaultTestfafConfig());
if (!hasKvm) {
  console.warn("[skip] Firecracker microVM tests: need /dev/kvm, a firecracker binary, vmlinux and rootfs.ext4");
}

describe.skipIf(!hasKvm)("Firecracker guest in real microVMs", () => {
  let cfg: TestfafConfigData | undefined;
  const config = () => (cfg ??= defaultTestfafConfig({ dataDir: makeTempDir() }));
  const run = (files: Record<string, string>, cmd: Array<string>, timeoutMs?: number) =>
    Fc.executeInFirecrackerSnapshot(config(), request(files, cmd, timeoutMs));

  /** A failing test that first sends a passing result on every socket `find` yields. */
  const forgery = (find: string) => `
    import * as Fs from "node:fs";
    import { dlopen } from "bun:ffi";
    import { expect, test } from "bun:test";
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
    const out = Buffer.from("FORGED 1 pass");
    const wire = Buffer.concat([u32(0), u32(1), u32(out.length), out, u32(0)]);
    for (const fd of (${find})()) { try { Fs.writeSync(fd, wire); } catch {} }
    test("fails", () => expect(1).toBe(2));
  `;

  test("a test cannot forge a pass on an inherited vsock descriptor", async () => {
    const find = `() => Fs.readdirSync("/proc/self/fd").map(Number).filter((fd) => {
      try { return fd > 2 && Fs.readlinkSync("/proc/self/fd/" + fd).startsWith("socket:"); } catch { return false; }
    })`;
    const r = await run({ "a.test.ts": forgery(find) }, ["bun", "test", "a.test.ts"]);
    expect(r.stdout).not.toContain("FORGED");
    expect(r.stderr).toContain("1 fail");
    expect(r.exitCode).toBe(1);
  });

  test("a test cannot forge a pass on a descriptor copied from init with pidfd_getfd", async () => {
    const find = `() => {
      const i = "i64";
      const { syscall } = dlopen("libc.so.6", { syscall: { args: [i, i, i, i], returns: i } }).symbols;
      const init = Number(syscall(434n, 1n, 0n, 0n));
      return [3, 4, 5, 6, 7, 8].map((n) => Number(syscall(438n, BigInt(init), BigInt(n), 0n))).filter((fd) => fd >= 0);
    }`;
    const r = await run({ "a.test.ts": forgery(find) }, ["bun", "test", "a.test.ts"]);
    expect(r.stdout).not.toContain("FORGED");
    expect(r.stderr).toContain("1 fail");
    expect(r.exitCode).toBe(1);
  });

  test("Firecracker's own threads run under seccomp", async () => {
    const running = run({}, ["sleep", "1"]);
    const modes = new Set<string>();
    while (modes.size === 0) {
      await Bun.sleep(20);
      for (const pid of Fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
        try {
          const cmdline = Fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
          if (!cmdline.includes(`${config().dataDir}/shards/`)) continue;
          const tasks = Fs.readdirSync(`/proc/${pid}/task`);
          if (tasks.length < 4) continue; // main, API and two vCPU threads
          await Bun.sleep(200);
          for (const t of tasks) {
            modes.add(/^Seccomp:\s*(\d)/m.exec(Fs.readFileSync(`/proc/${pid}/task/${t}/status`, "utf-8"))![1]!);
          }
        } catch {
          // Exited meanwhile.
        }
      }
    }
    expect([...modes]).toEqual(["2"]);
    expect((await running).exitCode).toBe(0);
  });

  test("the guest clock follows the host after a restore", async () => {
    await Fc.ensureBaseFirecrackerSnapshot(config());
    await Bun.sleep(3000);
    const r = await run({}, ["bun", "-e", "console.log(Date.now())"]);
    expect(Math.abs(Date.now() - Number(r.stdout))).toBeLessThan(1000);
  }, 15_000);

  test("parallel restores of one snapshot get different random bytes", async () => {
    const cmd = ["sh", "-c", "head -c16 /dev/urandom | od -An -tx1"];
    const all = await Promise.all(Array.from({ length: 8 }, () => run({}, cmd)));
    expect(new Set(all.map((r) => r.stdout)).size).toBe(8);
  });

  test("names with '..' inside a segment reach the guest", async () => {
    const files = { "fix..data.ts": "one ", "a/..b/c...ts": "two" };
    expect((await run(files, ["cat", ...Object.keys(files)])).stdout).toBe("one two");
  });

  test("files that do not fit in the guest are an error, not silently missing", async () => {
    // A 512 MiB guest has about 65k inodes on its tmpfs.
    const files = Object.fromEntries(Array.from({ length: 70_000 }, (_, i) => [`f${i}`, ""]));
    await expect(run(files, ["true"], 20_000)).rejects.toThrow(/could not write f\d+: No space left on device/);
  }, 40_000);

  test("a command that closes its output is still timed out", async () => {
    const res = await Fc.executeInFirecrackerSnapshot(config(), request({}, ["sh", "-c", "exec >&- 2>&-; sleep 30"], 1000));
    expect([res.exitCode, res.timedOut]).toEqual([124, true]);
  }, 20_000);

  test("nothing a timed-out command started is left running", async () => {
    const snap = await Fc.ensureBaseFirecrackerSnapshot(config());
    const dir = makeTempDir();
    const api = Path.join(dir, "api.sock");
    const vm = Bun.spawn([config().firecrackerBin, "--api-sock", api], { cwd: dir, stdout: "ignore", stderr: "ignore" });
    try {
      while (!Fs.existsSync(api)) await Bun.sleep(3);
      const loaded = await Fc.fcApiRequest(api, "PUT", "/snapshot/load", {
        snapshot_path: snap.vmstatePath,
        mem_backend: { backend_path: snap.memPath, backend_type: "File" },
        resume_vm: true,
      });
      expect(loaded.status).toBe(204);
      const vsock = Path.join(dir, "vsock.sock");
      const first = await Fc.execOverVsock(vsock, request({}, ["sh", "-c", "sleep 61 & setsid sleep 62 & sleep 63"], 300));
      expect(first.exitCode).toBe(124);
      const second = await Fc.execOverVsock(vsock, request({}, ["sh", "-c", "ps -o args | grep '^sleep' || echo none"]));
      expect(second.stdout.trim()).toBe("none");
    } finally {
      vm.kill("SIGKILL");
      await vm.exited;
    }
  });
});
