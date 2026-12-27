import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Net from "node:net";
import * as Os from "node:os";
import * as Path from "node:path";
import type { TestfafConfigData } from "../config.ts";
import { walkFiles } from "../services/detector.ts";
import { collectShardClosure } from "../services/graph.ts";
import type { SandboxExecRequest, SandboxExecResult } from "./backend.ts";

// Firecracker runs here with its default seccomp filters, as the user running testfaf.
// Its jailer (chroot, cgroups, separate uid) needs root and is NOT used.

const GUEST_VSOCK_PORT = 5200;
/** First word of every request. Keep in step with guest/init.c. */
const REQUEST_MAGIC = 0x54464632;
const GUEST_READY = "TESTFAF_GUEST_READY";
const GUEST_PROTOCOL = "v2";
/** guest/init.c keeps at most 256 KiB each of stdout and stderr, after 16 header bytes. */
const MAX_RESPONSE_BYTES = 16 + 2 * 256 * 1024;
const VSOCK_GRACE_MS = 5000;
/** Timers fire at once when given more than a signed 32-bit number of milliseconds. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1 - VSOCK_GRACE_MS;
const MACHINE_CONFIG = {
  vcpu_count: 2,
  mem_size_mib: 512,
  smt: false,
  track_dirty_pages: false,
};
const BOOT_ARGS =
  "console=ttyS0 reboot=k panic=1 pci=off quiet init=/sbin/testfaf-init";

/**
 * Whether this Firecracker has the fix for GHSA-48ww-rqpp-2mgm: 1.16.2 and later 1.16
 * patches, or 1.17.0 and up. A pre-release such as `1.17.0-dev` may predate the fix.
 */
export const isPatchedFirecracker = (version: string): boolean => {
  const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version);
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major !== 1) return major > 1;
  if (minor === 16) return patch > 2 || (patch === 2 && !m[4]);
  return minor > 17 || (minor === 17 && (patch > 0 || !m[4]));
};

const versionChecks = new Map<string, Promise<string>>();

/** Version of the Firecracker binary, or a clear error when it is too old or unreadable. */
const checkFirecrackerVersion = (bin: string): Promise<string> => {
  const file = Fs.realpathSync(Bun.which(bin) ?? bin);
  const st = Fs.statSync(file);
  // Size and times, so replacing the binary under a running server is noticed.
  const key = `${file}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  const known = versionChecks.get(key);
  if (known) return known;
  const check = (async () => {
    const proc = Bun.spawn([file, "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const version = /Firecracker v(\S+)/.exec(out)?.[1];
    if (!version || !isPatchedFirecracker(version)) {
      throw new Error(
        `Firecracker 1.16.2+ (1.16 line) or 1.17.0+ is required (GHSA-48ww-rqpp-2mgm), but ${bin} --version reported ${version ?? "no version"}. Install a newer release or set TESTFAF_FIRECRACKER_BIN.`,
      );
    }
    return version;
  })();
  versionChecks.set(key, check);
  check.catch(() => versionChecks.delete(key));
  return check;
};

/**
 * HTTP over Unix domain socket helper for the Firecracker management API.
 */
export const fcApiRequest = async (
  socketPath: string,
  method: "PUT" | "PATCH" | "GET",
  endpoint: string,
  body?: unknown,
): Promise<{ status: number; body: string }> => {
  const res = await fetch(`http://localhost${endpoint}`, {
    method,
    headers:
      body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    unix: socketPath,
  } as RequestInit);
  return { status: res.status, body: await res.text() };
};

const fcApiMustOk = async (
  socketPath: string,
  method: "PUT" | "PATCH" | "GET",
  endpoint: string,
  body?: unknown,
): Promise<void> => {
  const res = await fcApiRequest(socketPath, method, endpoint, body);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(
      `Firecracker ${method} ${endpoint} failed (${res.status}): ${res.body}`,
    );
  }
};

const waitForFile = async (
  filePath: string,
  timeoutMs: number,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (Fs.existsSync(filePath)) return;
    await Bun.sleep(3);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
};

/** Reads the console until guest/init.c says it is listening, and checks it is our init. */
const waitForGuestReady = async (
  stream: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<void> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let acc = "";
  const deadline = performance.now() + timeoutMs;

  try {
    while (performance.now() < deadline) {
      const remaining = Math.max(10, deadline - performance.now());
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(remaining).then(() => ({ timeout: true as const })),
      ]);
      if ("timeout" in chunk || chunk.done) break;
      acc += decoder.decode(chunk.value, { stream: true });
      const ready = new RegExp(`${GUEST_READY}([^\\n]*)\\n`).exec(acc);
      if (!ready) continue;
      if (ready[1]!.trim() === GUEST_PROTOCOL) return;
      throw new Error(
        "rootfs.ext4 was built by a different testfaf version. Run `bash scripts/build-firecracker-rootfs.sh` again.",
      );
    }
    throw new Error(
      `Timed out waiting for the Firecracker guest to start. Console output:\n${acc.slice(-2000)}`,
    );
  } finally {
    reader.releaseLock();
  }
};

const u32be = (n: number): Buffer => {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
};

const encodeString = (s: string): Buffer => {
  const bytes = Buffer.from(s, "utf-8");
  return Buffer.concat([u32be(bytes.length), bytes]);
};

const isSmallWorkspace = (rootDir: string, limit: number): Array<string> | null => {
  const out: Array<string> = [];
  const skip = new Set([".git", "node_modules", ".next", "dist", "build", ".testfaf", "target"]);
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];
  while (stack.length > 0) {
    const { abs, rel } = stack.pop()!;
    let entries: Array<Fs.Dirent>;
    try {
      entries = Fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = Path.join(abs, e.name);
      if (e.isDirectory()) {
        stack.push({ abs: childAbs, rel: childRel });
      } else if (e.isFile()) {
        out.push(childRel);
        if (out.length > limit) return null;
      }
    }
  }
  return out.sort();
};

/** Built at send time: the guest sets its clock from this. */
const requestHeader = (): Buffer => {
  const now = Date.now();
  return Buffer.concat([
    u32be(REQUEST_MAGIC),
    u32be(Math.floor(now / 2 ** 32)),
    u32be(now),
  ]);
};

const buildWirePayload = (req: SandboxExecRequest, timeoutMs: number): Buffer => {
  const parts: Array<Buffer> = [];

  // argv
  parts.push(u32be(req.cmd.length));
  for (const arg of req.cmd) {
    parts.push(encodeString(arg));
  }

  // env
  const envEntries = Object.entries(req.env).map(([k, v]) => `${k}=${v}`);
  parts.push(u32be(envEntries.length));
  for (const entry of envEntries) {
    parts.push(encodeString(entry));
  }

  // timeout_ms
  parts.push(u32be(timeoutMs));

  // workspace files: stream minimal transitive import closure when shardFiles are given
  // on large monorepos (avoids walking/pushing 1GB+ over vsock), else stream full workspace.
  const relFiles =
    req.shardFiles && req.shardFiles.length > 0
      ? (isSmallWorkspace(req.rootDir, 250) ??
        collectShardClosure(req.rootDir, req.shardFiles))
      : walkFiles(req.rootDir);
  const fileBufs: Array<{ rel: string; data: Buffer }> = [];
  for (const rel of relFiles) {
    try {
      const data = Fs.readFileSync(Path.join(req.rootDir, rel));
      fileBufs.push({ rel, data });
    } catch {
      // skip unreadable
    }
  }
  parts.push(u32be(fileBufs.length));
  for (const f of fileBufs) {
    parts.push(encodeString(f.rel));
    parts.push(u32be(f.data.length));
    parts.push(f.data);
  }

  return Buffer.concat(parts);
};

/**
 * Connects to a Firecracker virtio-vsock host Unix socket, performs Firecracker's
 * `CONNECT <port>\n` -> `OK <host_port>\n` handshake, sends the binary execution
 * request, and decodes the structured guest response.
 */
export const execOverVsock = async (
  vsockPath: string,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  const timeoutMs = Math.min(req.timeoutMs, MAX_TIMEOUT_MS);
  const wirePayload = buildWirePayload(req, timeoutMs);
  const startedAt = performance.now();

  return new Promise<SandboxExecResult>((resolve, reject) => {
    const sock = Net.createConnection(vsockPath);
    let handshakeDone = false;
    // The guest is untrusted: this never grows, whatever it sends.
    const buf = Buffer.allocUnsafe(MAX_RESPONSE_BYTES);
    let len = 0;
    let settled = false;

    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      return true;
    };
    const finishErr = (message: string) => {
      if (settle()) reject(new Error(message));
    };

    const timer = setTimeout(() => {
      finishErr(
        `Firecracker vsock execution timed out after ${timeoutMs + VSOCK_GRACE_MS}ms`,
      );
    }, timeoutMs + VSOCK_GRACE_MS);

    sock.on("error", (err) => finishErr(err.message));

    sock.on("connect", () => {
      sock.write(`CONNECT ${GUEST_VSOCK_PORT}\n`);
    });

    sock.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (len + chunk.length > MAX_RESPONSE_BYTES) {
        finishErr(`Firecracker guest sent more than ${MAX_RESPONSE_BYTES} bytes`);
        return;
      }
      chunk.copy(buf, len);
      len += chunk.length;

      if (!handshakeDone) {
        const nl = buf.subarray(0, len).indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.toString("utf-8", 0, nl).trim();
        buf.copyWithin(0, nl + 1, len);
        len -= nl + 1;
        if (!line.startsWith("OK ")) {
          finishErr(`Firecracker vsock handshake failed: ${line}`);
          return;
        }
        handshakeDone = true;
        sock.write(requestHeader());
        sock.write(wirePayload);
      }

      // Response format:
      // [4B exit_code][4B dur_ms][4B stdout_len][stdout][4B stderr_len][stderr]
      if (len < 12) return;
      const stdoutEnd = 12 + buf.readUInt32BE(8);
      if (stdoutEnd + 4 <= MAX_RESPONSE_BYTES && len < stdoutEnd + 4) return;
      const totalLen =
        stdoutEnd + 4 <= MAX_RESPONSE_BYTES
          ? stdoutEnd + 4 + buf.readUInt32BE(stdoutEnd)
          : stdoutEnd + 4;
      if (totalLen > MAX_RESPONSE_BYTES) {
        finishErr(
          `Firecracker guest announced a ${totalLen} byte response; the limit is ${MAX_RESPONSE_BYTES}`,
        );
        return;
      }
      if (len < totalLen) return;

      const exitCode = buf.readInt32BE(0);
      const guestDurMs = buf.readUInt32BE(4);
      const stdout = buf.toString("utf-8", 12, stdoutEnd);
      const stderr = buf.toString("utf-8", stdoutEnd + 4, totalLen);
      if (exitCode < 0) {
        finishErr(`Firecracker guest could not run the shard: ${stderr}`);
        return;
      }
      settle();
      resolve({
        exitCode,
        stdout,
        stderr,
        durationMs: Math.max(guestDurMs, Math.round(performance.now() - startedAt)),
        timedOut: exitCode === 124,
      });
    });

    sock.on("end", () => {
      finishErr(
        `Firecracker vsock closed early (got ${len} bytes, handshake=${handshakeDone})`,
      );
    });
  });
};

interface SnapshotFiles {
  readonly snapshotDir: string;
  readonly vmstatePath: string;
  readonly memPath: string;
  readonly rootfsPath: string;
}

const snapshotInFlight = new Map<string, Promise<SnapshotFiles>>();

/** Everything a snapshot depends on: change any of it and a new snapshot is made. */
const computeSnapshotStamp = (
  cfg: TestfafConfigData,
  firecrackerVersion: string,
): string => {
  // ctime as well as mtime: `cp -p` and `touch -r` keep the mtime of an older image.
  const image = (path: string) => {
    const st = Fs.statSync(path);
    return [Path.resolve(path), st.size, st.mtimeMs, st.ctimeMs, st.ino];
  };
  return Crypto.createHash("sha256")
    .update(
      JSON.stringify([
        firecrackerVersion,
        GUEST_PROTOCOL,
        Os.release(),
        MACHINE_CONFIG,
        BOOT_ARGS,
        image(cfg.firecrackerKernelPath),
        image(cfg.firecrackerRootfsPath),
      ]),
    )
    .digest("hex")
    .slice(0, 12);
};

/**
 * Boots 1 template Firecracker microVM until `/sbin/testfaf-init` prints
 * `TESTFAF_GUEST_READY`, pauses it, and writes a reusable full snapshot
 * (`vmstate` + CoW `mem` file). Subsequent shards restore directly from this
 * snapshot in ~10-25ms with zero kernel boot!
 */
export const ensureBaseFirecrackerSnapshot = async (
  cfg: TestfafConfigData,
): Promise<SnapshotFiles> => {
  const stamp = computeSnapshotStamp(
    cfg,
    await checkFirecrackerVersion(cfg.firecrackerBin),
  );
  const snapshotDir = Path.join(cfg.dataDir, "fc-snapshots", `base-${stamp}`);
  const vmstatePath = Path.join(snapshotDir, "vmstate.snap");
  const memPath = Path.join(snapshotDir, "mem.snap");
  const isMade = () => Fs.existsSync(vmstatePath) && Fs.existsSync(memPath);
  const rootfsPath = Path.resolve(cfg.firecrackerRootfsPath);

  const existing = snapshotInFlight.get(snapshotDir);
  if (existing) return existing;

  if (isMade()) {
    return { snapshotDir, vmstatePath, memPath, rootfsPath };
  }

  const task = (async (): Promise<SnapshotFiles> => {
    // Renamed when complete, so that no other server on this data folder sees half a snapshot.
    const parent = Path.dirname(snapshotDir);
    Fs.mkdirSync(parent, { recursive: true });
    // Left by a server that was killed in this function. Each can hold the VM's whole memory.
    for (const name of Fs.readdirSync(parent).filter((n) => n.startsWith("new-"))) {
      const old = Path.join(parent, name);
      const age = Date.now() - (Fs.statSync(old, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 3_600_000) Fs.rmSync(old, { recursive: true, force: true });
    }
    const buildDir = Fs.mkdtempSync(Path.join(parent, "new-"));
    const apiSock = Path.join(buildDir, "create-api.sock");
    const vsockRel = "vsock.sock";

    const fc = Bun.spawn([cfg.firecrackerBin, "--api-sock", apiSock], {
      cwd: buildDir,
      stdout: "pipe",
      stderr: "ignore",
    });

    try {
      await waitForFile(apiSock, 5000);

      await fcApiMustOk(apiSock, "PUT", "/machine-config", MACHINE_CONFIG);

      await fcApiMustOk(apiSock, "PUT", "/boot-source", {
        kernel_image_path: Path.resolve(cfg.firecrackerKernelPath),
        boot_args: BOOT_ARGS,
      });

      await fcApiMustOk(apiSock, "PUT", "/drives/rootfs", {
        drive_id: "rootfs",
        path_on_host: rootfsPath,
        is_root_device: true,
        is_read_only: true,
      });

      await fcApiMustOk(apiSock, "PUT", "/vsock", {
        guest_cid: 3,
        uds_path: vsockRel,
      });

      await fcApiMustOk(apiSock, "PUT", "/actions", {
        action_type: "InstanceStart",
      });

      // Wait until PID 1 has mounted tmpfs + bound AF_VSOCK:5200
      await waitForGuestReady(fc.stdout, 15000);

      // Pause VM and capture full RAM + vCPU state snapshot
      await fcApiMustOk(apiSock, "PATCH", "/vm", { state: "Paused" });
      await fcApiMustOk(apiSock, "PUT", "/snapshot/create", {
        snapshot_type: "Full",
        snapshot_path: Path.join(buildDir, Path.basename(vmstatePath)),
        mem_file_path: Path.join(buildDir, Path.basename(memPath)),
      });
      Fs.rmSync(apiSock, { force: true });
      Fs.rmSync(Path.join(buildDir, vsockRel), { force: true });
      try {
        Fs.renameSync(buildDir, snapshotDir);
      } catch {
        // Either another server was first, or files are missing from a finished snapshot.
        if (!isMade()) {
          Fs.rmSync(snapshotDir, { recursive: true, force: true });
          Fs.renameSync(buildDir, snapshotDir);
        }
      }

      return { snapshotDir, vmstatePath, memPath, rootfsPath };
    } finally {
      try {
        fc.kill("SIGKILL");
      } catch {
        // already dead
      }
      await fc.exited;
      Fs.rmSync(buildDir, { recursive: true, force: true });
    }
  })();

  snapshotInFlight.set(snapshotDir, task);
  try {
    return await task;
  } finally {
    snapshotInFlight.delete(snapshotDir);
  }
};

/**
 * Restores an isolated Firecracker microVM directly from the warm base snapshot
 * (CoW memory mmap + shared read-only rootfs + per-shard vsock socket), executes
 * the shard test command inside the KVM guest, and tears down the microVM.
 */
export const executeInFirecrackerSnapshot = async (
  cfg: TestfafConfigData,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  const snap = await ensureBaseFirecrackerSnapshot(cfg);
  const shardDir = Path.join(
    cfg.dataDir,
    "shards",
    `fc-${Crypto.randomBytes(6).toString("hex")}`,
  );
  Fs.mkdirSync(shardDir, { recursive: true });

  const apiSock = Path.join(shardDir, "api.sock");
  const vsockAbs = Path.join(shardDir, "vsock.sock");

  // stdout is the guest's console, which tests can write to without end. An unread pipe
  // would collect it in this process's memory.
  const fc = Bun.spawn([cfg.firecrackerBin, "--api-sock", apiSock], {
    cwd: shardDir,
    stdout: "ignore",
    stderr: "ignore",
  });

  try {
    await waitForFile(apiSock, 5000);

    await fcApiMustOk(apiSock, "PUT", "/snapshot/load", {
      snapshot_path: snap.vmstatePath,
      mem_backend: {
        backend_path: snap.memPath,
        backend_type: "File",
      },
      resume_vm: true,
    });

    await waitForFile(vsockAbs, 3000);
    // The microVM is restored and listening: what comes after is the shard's own work.
    const readyAt = performance.now();
    return { ...(await execOverVsock(vsockAbs, req)), readyAt };
  } finally {
    try {
      fc.kill("SIGKILL");
    } catch {
      // already exited
    }
    await fc.exited;
    Fs.rmSync(shardDir, { recursive: true, force: true });
  }
};
