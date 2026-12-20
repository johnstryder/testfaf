import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Net from "node:net";
import * as Path from "node:path";
import type { TestfafConfigData } from "../config.ts";
import { walkFiles } from "../services/detector.ts";
import { collectShardClosure } from "../services/graph.ts";
import type { SandboxExecRequest, SandboxExecResult } from "./backend.ts";

const GUEST_VSOCK_PORT = 5200;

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

const waitForStdoutMarker = async (
  stream: ReadableStream<Uint8Array>,
  marker: string,
  timeoutMs: number,
): Promise<string> => {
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
      if ("timeout" in chunk) break;
      if (chunk.done) break;
      if (chunk.value) {
        acc += decoder.decode(chunk.value, { stream: true });
        if (acc.includes(marker)) return acc;
      }
    }
    throw new Error(
      `Timed out waiting for Firecracker guest marker "${marker}". Console output:\n${acc.slice(-2000)}`,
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

const buildWirePayload = (req: SandboxExecRequest): Buffer => {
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
  parts.push(u32be(req.timeoutMs));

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
const execOverVsock = async (
  vsockPath: string,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  const wirePayload = buildWirePayload(req);
  const startedAt = performance.now();

  return new Promise<SandboxExecResult>((resolve, reject) => {
    const sock = Net.createConnection(vsockPath);
    let handshakeDone = false;
    let buf = Buffer.alloc(0);
    let settled = false;

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishErr(
        new Error(
          `Firecracker vsock execution timed out after ${req.timeoutMs + 5000}ms`,
        ),
      );
    }, req.timeoutMs + 5000);

    sock.on("error", (err) => {
      clearTimeout(timer);
      finishErr(err);
    });

    sock.on("connect", () => {
      sock.write(`CONNECT ${GUEST_VSOCK_PORT}\n`);
    });

    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);

      if (!handshakeDone) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf-8").trim();
        buf = buf.subarray(nl + 1);
        if (!line.startsWith("OK ")) {
          clearTimeout(timer);
          finishErr(new Error(`Firecracker vsock handshake failed: ${line}`));
          return;
        }
        handshakeDone = true;
        sock.write(wirePayload);
      }

      // Response format:
      // [4B exit_code][4B dur_ms][4B stdout_len][stdout][4B stderr_len][stderr]
      if (buf.length < 12) return;
      const exitCode = buf.readInt32BE(0);
      const guestDurMs = buf.readUInt32BE(4);
      const stdoutLen = buf.readUInt32BE(8);
      if (buf.length < 12 + stdoutLen + 4) return;
      const stderrLen = buf.readUInt32BE(12 + stdoutLen);
      const totalLen = 12 + stdoutLen + 4 + stderrLen;
      if (buf.length < totalLen) return;

      const stdout = buf
        .subarray(12, 12 + stdoutLen)
        .toString("utf-8");
      const stderr = buf
        .subarray(16 + stdoutLen, totalLen)
        .toString("utf-8");

      clearTimeout(timer);
      settled = true;
      sock.end();
      resolve({
        exitCode,
        stdout,
        stderr,
        durationMs: Math.max(guestDurMs, Math.round(performance.now() - startedAt)),
        timedOut: exitCode === 124,
      });
    });

    sock.on("end", () => {
      if (!settled) {
        clearTimeout(timer);
        finishErr(
          new Error(
            `Firecracker vsock closed early (got ${buf.length} bytes, handshake=${handshakeDone})`,
          ),
        );
      }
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

const computeImageStamp = (kernelPath: string, rootfsPath: string): string => {
  const ks = Fs.statSync(kernelPath);
  const rs = Fs.statSync(rootfsPath);
  return Crypto.createHash("sha256")
    .update(`${kernelPath}:${ks.size}:${ks.mtimeMs}:${rootfsPath}:${rs.size}:${rs.mtimeMs}`)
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
  const stamp = computeImageStamp(
    cfg.firecrackerKernelPath,
    cfg.firecrackerRootfsPath,
  );
  const snapshotDir = Path.join(cfg.dataDir, "fc-snapshots", `base-${stamp}`);
  const vmstatePath = Path.join(snapshotDir, "vmstate.snap");
  const memPath = Path.join(snapshotDir, "mem.snap");
  const rootfsPath = Path.resolve(cfg.firecrackerRootfsPath);

  if (Fs.existsSync(vmstatePath) && Fs.existsSync(memPath)) {
    return { snapshotDir, vmstatePath, memPath, rootfsPath };
  }

  const existing = snapshotInFlight.get(stamp);
  if (existing) return existing;

  const task = (async (): Promise<SnapshotFiles> => {
    Fs.mkdirSync(snapshotDir, { recursive: true });
    const apiSock = Path.join(snapshotDir, "create-api.sock");
    const vsockRel = "vsock.sock";
    const vsockAbs = Path.join(snapshotDir, vsockRel);
    Fs.rmSync(apiSock, { force: true });
    Fs.rmSync(vsockAbs, { force: true });

    const fc = Bun.spawn(
      [cfg.firecrackerBin, "--api-sock", apiSock, "--no-seccomp"],
      {
        cwd: snapshotDir,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      await waitForFile(apiSock, 5000);

      await fcApiMustOk(apiSock, "PUT", "/machine-config", {
        vcpu_count: 2,
        mem_size_mib: 512,
        smt: false,
        track_dirty_pages: false,
      });

      await fcApiMustOk(apiSock, "PUT", "/boot-source", {
        kernel_image_path: Path.resolve(cfg.firecrackerKernelPath),
        boot_args:
          "console=ttyS0 reboot=k panic=1 pci=off quiet init=/sbin/testfaf-init",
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
      await waitForStdoutMarker(fc.stdout, "TESTFAF_GUEST_READY", 15000);

      // Pause VM and capture full RAM + vCPU state snapshot
      await fcApiMustOk(apiSock, "PATCH", "/vm", { state: "Paused" });
      await fcApiMustOk(apiSock, "PUT", "/snapshot/create", {
        snapshot_type: "Full",
        snapshot_path: vmstatePath,
        mem_file_path: memPath,
      });

      return { snapshotDir, vmstatePath, memPath, rootfsPath };
    } catch (err) {
      Fs.rmSync(vmstatePath, { force: true });
      Fs.rmSync(memPath, { force: true });
      throw err;
    } finally {
      try {
        fc.kill("SIGKILL");
      } catch {
        // already dead
      }
      await fc.exited;
      Fs.rmSync(apiSock, { force: true });
      Fs.rmSync(vsockAbs, { force: true });
    }
  })();

  snapshotInFlight.set(stamp, task);
  try {
    return await task;
  } finally {
    snapshotInFlight.delete(stamp);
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

  const fc = Bun.spawn(
    [cfg.firecrackerBin, "--api-sock", apiSock, "--no-seccomp"],
    {
      cwd: shardDir,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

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
