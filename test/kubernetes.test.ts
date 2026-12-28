import { afterAll, describe, expect, test } from "bun:test";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { defaultTestfafConfig } from "../src/config.ts";
import {
  buildShardPodSpec,
  buildShardWrapperScript,
  collectArchiveChunks,
  createTarGzArchive,
  escapeK8sCommandArg,
  executeInKubernetesPod,
  parseShardEnvelope,
  resolveKubernetesConnection,
  rewriteShardCommandForPod,
  truncateOutputPreservingJunit,
} from "../src/sandbox/kubernetes.ts";
import { makeCoreServicesLayer, makeWebHandler } from "../src/server.ts";
import { TestOrchestrator } from "../src/services/orchestrator.ts";
import { STORYBOOK_REPORTER } from "../src/services/storybook.ts";
import { extractJunit } from "../src/services/test-report.ts";

const tempDirs: Array<string> = [];
const makeTempDir = (prefix: string) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      Fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

/**
 * Faithful port of Kubernetes `third_party/forked/golang/expansion.Expand` for `command`/`env`:
 * `$$` collapses to literal `$`, `$(NAME)` expands from `env` (or stays literal if unset).
 */
const k8sExpandVars = (input: string, env: Record<string, string>): string => {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "$" && i + 1 < input.length) {
      if (input[i + 1] === "$") {
        out += "$";
        i++;
        continue;
      }
      if (input[i + 1] === "(") {
        const close = input.indexOf(")", i + 2);
        if (close > i + 2) {
          const name = input.slice(i + 2, close);
          out += name in env ? env[name]! : input.slice(i, close + 1);
          i = close;
          continue;
        }
      }
    }
    out += input[i]!;
  }
  return out;
};

interface MockK8sOptions {
  readonly expectedToken?: string;
  readonly expectedNamespace?: string;
  readonly simulateWaitingError?: { readonly reason: string; readonly message: string };
  readonly simulateFailedPod?: {
    readonly exitCode?: number;
    readonly reason: string;
    readonly podReason?: string;
    readonly disruptionReason?: string;
    readonly deletionTimestamp?: string;
    readonly message?: string;
    readonly logs: string;
    readonly noContainerStatus?: boolean;
  };
  readonly failPost429Count?: number;
  readonly failPollCount?: number;
  readonly failPostPodStatus?: number;
  readonly failDeleteCount?: number;
  readonly failLogStatus?: number;
  readonly extraStderr?: string;
}

/**
 * Loopback-only, authenticated mock of the Kubernetes Core v1 API.
 * Runs the Pod's real `/bin/sh -c <wrapper> testfaf-shard <cmd...>` inside isolated temp dirs
 * with a minimal allowlisted environment and authentic Kubernetes `expansion.Expand` semantics.
 */
const startMockK8sApi = (opts: MockK8sOptions = {}) => {
  const token = opts.expectedToken ?? `mock-${Crypto.randomBytes(8).toString("hex")}`;
  const configMaps = new Map<string, { immutable?: boolean; binaryData: Record<string, string> }>();
  const pods = new Map<
    string,
    {
      spec: Record<string, unknown>;
      phase: string;
      waiting?: { reason: string; message: string };
      terminated?: { exitCode: number; reason: string; message?: string };
      logs: string;
      polls: number;
    }
  >();
  const deletedPods = new Set<string>();
  const deletedConfigMaps = new Set<string>();
  let createdPodCount = 0;
  let createdConfigMapCount = 0;
  let remainingPost429 = opts.failPost429Count ?? 0;
  let remainingPollFails = opts.failPollCount ?? 0;
  let remainingDeleteFails = opts.failDeleteCount ?? 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return Response.json({ message: "Unauthorized", reason: "Unauthorized" }, { status: 401 });
      }
      const url = new URL(req.url);
      const ns = opts.expectedNamespace ?? "testfaf-shards";
      const prefix = `/api/v1/namespaces/${ns}`;

      if (req.method === "POST" && url.pathname === `${prefix}/configmaps`) {
        if (remainingPost429 > 0) {
          remainingPost429--;
          return Response.json({ message: "Rate limited" }, { status: 429 });
        }
        const body = (await req.json()) as {
          immutable?: boolean;
          metadata: { name: string };
          binaryData: Record<string, string>;
        };
        createdConfigMapCount++;
        configMaps.set(body.metadata.name, {
          ...(body.immutable !== undefined ? { immutable: body.immutable } : {}),
          binaryData: body.binaryData,
        });
        return Response.json(body, { status: 201 });
      }

      if (req.method === "DELETE" && url.pathname.startsWith(`${prefix}/configmaps/`)) {
        if (remainingDeleteFails > 0) {
          remainingDeleteFails--;
          return Response.json({ message: "Transient delete failure" }, { status: 500 });
        }
        const name = decodeURIComponent(url.pathname.slice(`${prefix}/configmaps/`.length));
        configMaps.delete(name);
        deletedConfigMaps.add(name);
        return Response.json({ status: "Success" });
      }

      if (req.method === "POST" && url.pathname === `${prefix}/pods`) {
        const body = (await req.json()) as {
          metadata: { name: string };
          spec: {
            containers: Array<{
              command: Array<string>;
              env?: Array<{ name: string; value: string }>;
            }>;
            volumes: Array<{
              name: string;
              projected?: { sources: Array<{ configMap: { name: string } }> };
            }>;
          };
        };
        const podName = body.metadata.name;
        createdPodCount++;

        if (opts.failPostPodStatus) {
          pods.set(podName, { spec: body.spec, phase: "Pending", logs: "", polls: 0 });
          return Response.json({ message: "Gateway Timeout" }, { status: opts.failPostPodStatus });
        }

        if (opts.simulateWaitingError) {
          pods.set(podName, {
            spec: body.spec,
            phase: "Pending",
            waiting: opts.simulateWaitingError,
            logs: "",
            polls: 0,
          });
          return Response.json(body, { status: 201 });
        }

        if (opts.simulateFailedPod) {
          pods.set(podName, {
            spec: body.spec,
            phase: "Failed",
            ...(opts.simulateFailedPod.noContainerStatus
              ? {}
              : {
                  terminated: {
                    exitCode: opts.simulateFailedPod.exitCode ?? 1,
                    reason: opts.simulateFailedPod.reason,
                    ...(opts.simulateFailedPod.message
                      ? { message: opts.simulateFailedPod.message }
                      : {}),
                  },
                }),
            logs: opts.simulateFailedPod.logs,
            polls: 0,
          });
          return Response.json(body, { status: 201 });
        }

        const podEntry: {
          spec: Record<string, unknown>;
          phase: string;
          waiting?: { reason: string; message: string };
          terminated?: { exitCode: number; reason: string; message?: string };
          logs: string;
          polls: number;
        } = {
          spec: body.spec,
          phase: "Pending",
          logs: "",
          polls: 0,
        };
        pods.set(podName, podEntry);

        void (async () => {
          const podRoot = makeTempDir(`k8s-mock-${podName}`);
          const bundleDir = Path.join(podRoot, "bundle");
          const workspaceDir = Path.join(podRoot, "workspace");
          const tmpDir = Path.join(podRoot, "tmp");
          Fs.mkdirSync(bundleDir, { recursive: true });
          Fs.mkdirSync(workspaceDir, { recursive: true });
          Fs.mkdirSync(tmpDir, { recursive: true });

          const bundleVol = body.spec.volumes.find((v) => v.name === "bundle");
          for (const src of bundleVol?.projected?.sources ?? []) {
            const cm = configMaps.get(src.configMap.name);
            if (!cm) continue;
            for (const [k, b64] of Object.entries(cm.binaryData)) {
              Fs.writeFileSync(Path.join(bundleDir, k), Buffer.from(b64, "base64"));
            }
          }

          const container = body.spec.containers[0]!;
          const env: Record<string, string> = {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmpDir,
          };
          for (const e of container.env ?? []) {
            env[e.name] = k8sExpandVars(e.value, env);
          }

          const expandedCmd = container.command.map((arg) => k8sExpandVars(arg, env));
          const rewrittenScript = expandedCmd[2]!
            .replaceAll("/testfaf-bundle", bundleDir)
            .replaceAll("/workspace", workspaceDir)
            .replaceAll("/tmp/.testfaf-", Path.join(tmpDir, ".testfaf-"))
            .replaceAll("/tmp/work", Path.join(tmpDir, "work"));
          const argv = [expandedCmd[0]!, expandedCmd[1]!, rewrittenScript, ...expandedCmd.slice(3)];

          podEntry.phase = "Running";
          const proc = Bun.spawn(argv, {
            cwd: workspaceDir,
            env,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          const noise = opts.extraStderr ? `${opts.extraStderr}\n` : "";
          podEntry.logs = `${noise}${stdout}${stderr}`;
          podEntry.terminated = {
            exitCode,
            reason: exitCode === 0 ? "Completed" : "Error",
          };
          podEntry.phase = exitCode === 0 ? "Succeeded" : "Failed";
        })();

        return Response.json(body, { status: 201 });
      }

      if (req.method === "GET" && url.pathname.startsWith(`${prefix}/pods/`) && url.pathname.endsWith("/log")) {
        if (opts.failLogStatus) {
          return Response.json({ message: "Log backend unavailable" }, { status: opts.failLogStatus });
        }
        const name = decodeURIComponent(
          url.pathname.slice(`${prefix}/pods/`.length, -"/log".length),
        );
        const pod = pods.get(name);
        if (!pod) return Response.json({ message: "Not found" }, { status: 404 });
        return new Response(pod.logs, { status: 200, headers: { "content-type": "text/plain" } });
      }

      if (req.method === "GET" && url.pathname.startsWith(`${prefix}/pods/`)) {
        if (remainingPollFails > 0) {
          remainingPollFails--;
          return Response.json({ message: "Too Many Requests" }, { status: 429 });
        }
        const name = decodeURIComponent(url.pathname.slice(`${prefix}/pods/`.length));
        const pod = pods.get(name);
        if (!pod) return Response.json({ message: "Not found" }, { status: 404 });
        pod.polls++;
        const state = pod.waiting
          ? { waiting: pod.waiting }
          : pod.terminated
            ? { terminated: pod.terminated }
            : pod.phase === "Running"
              ? { running: { startedAt: new Date().toISOString() } }
              : { waiting: { reason: "ContainerCreating" } };
        const containerStatuses =
          pod.phase === "Failed" && !pod.terminated && !pod.waiting
            ? []
            : [{ name: "shard", state }];
        const conditions = opts.simulateFailedPod?.disruptionReason
          ? [
              {
                type: "DisruptionTarget",
                status: "True",
                reason: opts.simulateFailedPod.disruptionReason,
                message: opts.simulateFailedPod.message ?? "Disrupted",
              },
            ]
          : undefined;
        return Response.json({
          metadata: {
            name,
            namespace: ns,
            ...(opts.simulateFailedPod?.deletionTimestamp
              ? { deletionTimestamp: opts.simulateFailedPod.deletionTimestamp }
              : {}),
          },
          status: {
            phase: pod.phase,
            ...(pod.phase === "Failed" && opts.simulateFailedPod && (!pod.terminated || opts.simulateFailedPod.podReason)
              ? {
                  reason: opts.simulateFailedPod.podReason ?? opts.simulateFailedPod.reason,
                  ...(opts.simulateFailedPod.message ? { message: opts.simulateFailedPod.message } : {}),
                }
              : {}),
            ...(conditions ? { conditions } : {}),
            containerStatuses,
          },
        });
      }

      if (req.method === "DELETE" && url.pathname.startsWith(`${prefix}/pods/`)) {
        if (remainingDeleteFails > 0) {
          remainingDeleteFails--;
          return Response.json({ message: "Transient delete failure" }, { status: 500 });
        }
        const name = decodeURIComponent(url.pathname.slice(`${prefix}/pods/`.length));
        pods.delete(name);
        deletedPods.add(name);
        return Response.json({ status: "Success" });
      }

      return Response.json({ message: `Unhandled ${req.method} ${url.pathname}` }, { status: 404 });
    },
  });

  return {
    server,
    token,
    url: `http://127.0.0.1:${server.port}`,
    stats: () => ({
      createdPodCount,
      createdConfigMapCount,
      remainingPods: pods.size,
      remainingConfigMaps: configMaps.size,
      deletedPods: deletedPods.size,
      deletedConfigMaps: deletedConfigMaps.size,
    }),
  };
};

describe("Kubernetes archive, symlink containment & wrapper utilities", () => {
  test("createTarGzArchive extracts cleanly with system tar for ustar prefix, PAX UTF-8 paths, and executable bits", () => {
    const ustarLongPath = `packages/${"nested-dir-segment/".repeat(6)}file.txt`;
    expect(Buffer.byteLength(ustarLongPath, "utf8")).toBeGreaterThan(100);
    expect(Buffer.byteLength(ustarLongPath, "utf8")).toBeLessThan(255);

    const paxUtf8Path = `packages/${"日本語ディレクトリ/".repeat(12)}deep.txt`;
    expect(Buffer.byteLength(paxUtf8Path, "utf8")).toBeGreaterThan(255);

    const binaryBytes = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x89, 0x50, 0x4e, 0x47]);
    const archive = createTarGzArchive([
      { path: "src/add.ts", content: Buffer.from("export const add = (a: number, b: number) => a + b;\n") },
      { path: "bin/run.sh", content: Buffer.from("#!/bin/sh\necho ok\n"), mode: 0o755 },
      { path: "data/blob.bin", content: binaryBytes },
      { path: ustarLongPath, content: Buffer.from("ustar content\n") },
      { path: paxUtf8Path, content: Buffer.from("pax utf8 content\n") },
    ]);

    const extractDir = makeTempDir("tar-extract");
    const proc = Bun.spawnSync(["tar", "-xzf", "-", "-C", extractDir], {
      stdin: archive,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(Fs.readFileSync(Path.join(extractDir, ustarLongPath), "utf8")).toBe("ustar content\n");
    expect(Fs.readFileSync(Path.join(extractDir, paxUtf8Path), "utf8")).toBe("pax utf8 content\n");
    expect(Buffer.compare(Fs.readFileSync(Path.join(extractDir, "data/blob.bin")), binaryBytes)).toBe(0);
    expect((Fs.statSync(Path.join(extractDir, "bin/run.sh")).mode & 0o111) !== 0).toBe(true);
  });

  test("createTarGzArchive handles empty archives and rejects unsafe paths", () => {
    const emptyArchive = createTarGzArchive([]);
    const extractDir = makeTempDir("tar-empty");
    const proc = Bun.spawnSync(["tar", "-xzf", "-", "-C", extractDir], {
      stdin: emptyArchive,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);

    for (const bad of ["../escape.txt", "/etc/passwd", "."]) {
      expect(() => createTarGzArchive([{ path: bad, content: Buffer.from("nope") }])).toThrow(
        /Unsafe archive file path/,
      );
    }
  });

  test("collectArchiveChunks keeps fixtures, configs, and in-root file/dir symlinks across >250-file repos, blocks external symlinks, and counts tar overhead", () => {
    const outsideDir = makeTempDir("k8s-outside-secret");
    const secretFile = Path.join(outsideDir, "token");
    Fs.writeFileSync(secretFile, "SUPER-SECRET-SA-TOKEN");

    const repoDir = makeTempDir("k8s-full-repo");
    Fs.mkdirSync(Path.join(repoDir, "src"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "packages/shared"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "fixtures"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "bin"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "scripts"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "dist"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "node_modules/pkg"), { recursive: true });
    for (let i = 0; i < 260; i++) {
      Fs.writeFileSync(Path.join(repoDir, "src", `f${i}.ts`), `export const n${i} = ${i};\n`);
    }
    Fs.writeFileSync(Path.join(repoDir, "packages/shared/a.txt"), "shared-content\n");
    Fs.writeFileSync(Path.join(repoDir, "vitest.config.ts"), "export default {};\n");
    Fs.writeFileSync(Path.join(repoDir, "fixtures/data.json"), '{"ok":true}\n');
    Fs.writeFileSync(Path.join(repoDir, "bin/helper.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    // Regular file named `build` must NOT be excluded by ARCHIVE_IGNORED_DIRS.
    Fs.writeFileSync(Path.join(repoDir, "scripts/build"), "#!/bin/sh\necho build\n", { mode: 0o755 });
    Fs.writeFileSync(Path.join(repoDir, "dist/excluded.test.ts"), "export const x = 1;\n");
    Fs.writeFileSync(Path.join(repoDir, "node_modules/pkg/index.js"), "ignored");
    // Safe in-root directory & file symlinks (including one named `build` -> `packages/shared`,
    // and one targeting an empty dir) vs symlink into excluded dir & external symlinks.
    Fs.mkdirSync(Path.join(repoDir, "empty-target"), { recursive: true });
    Fs.symlinkSync("packages/shared", Path.join(repoDir, "current"));
    Fs.symlinkSync("packages/shared", Path.join(repoDir, "build"));
    Fs.symlinkSync("empty-target", Path.join(repoDir, "empty-link"));
    Fs.symlinkSync("dist", Path.join(repoDir, "dist-link"));
    Fs.symlinkSync("fixtures/data.json", Path.join(repoDir, "data-link.json"));
    Fs.symlinkSync(secretFile, Path.join(repoDir, "escaped-leaf.txt"));
    Fs.symlinkSync(outsideDir, Path.join(repoDir, "escaped-dir"));

    const chunks = collectArchiveChunks(
      {
        rootDir: repoDir,
        cmd: ["bun", "test"],
        env: {},
        isolation: "kubernetes",
        timeoutMs: 10_000,
        // Exercise non-canonical paths (`//`, `./`, `..`) alongside symlink aliases.
        shardFiles: ["build/a.txt", "packages//shared/./a.txt", "./src/../src/f0.ts"],
      },
      512,
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const combined = Buffer.concat(chunks.map((c) => Buffer.from(c.base64, "base64")));
    const extractDir = makeTempDir("k8s-full-extract");
    const proc = Bun.spawnSync(["tar", "-xzf", "-", "-C", extractDir], {
      stdin: combined,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(Fs.existsSync(Path.join(extractDir, "vitest.config.ts"))).toBe(true);
    expect(Fs.existsSync(Path.join(extractDir, "fixtures/data.json"))).toBe(true);
    expect(Fs.existsSync(Path.join(extractDir, "bin/helper.sh"))).toBe(true);
    expect(Fs.existsSync(Path.join(extractDir, "scripts/build"))).toBe(true);
    expect(Fs.readFileSync(Path.join(extractDir, "packages/shared/a.txt"), "utf8")).toBe("shared-content\n");
    expect(Fs.readFileSync(Path.join(extractDir, "current/a.txt"), "utf8")).toBe("shared-content\n");
    expect(Fs.readFileSync(Path.join(extractDir, "build/a.txt"), "utf8")).toBe("shared-content\n");
    expect(Fs.statSync(Path.join(extractDir, "empty-link")).isDirectory()).toBe(true);
    expect(Fs.readFileSync(Path.join(extractDir, "data-link.json"), "utf8")).toBe('{"ok":true}\n');
    // Use lstatSync to prove `dist-link` itself was omitted (not extracted as a dangling symlink).
    expect(() => Fs.lstatSync(Path.join(extractDir, "dist-link"))).toThrow();
    expect(Fs.existsSync(Path.join(extractDir, "node_modules/pkg/index.js"))).toBe(false);
    expect(() => Fs.lstatSync(Path.join(extractDir, "escaped-leaf.txt"))).toThrow();
    expect(() => Fs.lstatSync(Path.join(extractDir, "escaped-dir"))).toThrow();

    // Selecting a shard file via a symlink into an excluded dir (or nested through an excluded dir) must throw.
    expect(() =>
      collectArchiveChunks({
        rootDir: repoDir,
        cmd: ["bun", "test"],
        env: {},
        isolation: "kubernetes",
        timeoutMs: 10_000,
        shardFiles: ["dist-link/excluded.test.ts"],
      }),
    ).toThrow(/excluded or unarchived target/);

    Fs.mkdirSync(Path.join(repoDir, "packages/shared/dist"), { recursive: true });
    Fs.symlinkSync("../../../src/f0.ts", Path.join(repoDir, "packages/shared/dist/nested-link.ts"));
    expect(() =>
      collectArchiveChunks({
        rootDir: repoDir,
        cmd: ["bun", "test"],
        env: {},
        isolation: "kubernetes",
        timeoutMs: 10_000,
        shardFiles: ["current/dist/nested-link.ts"],
      }),
    ).toThrow(/excluded or unarchived target/);

    // Empty files still consume 512 bytes of tar header framing each and must hit the cap.
    const emptyFilesDir = makeTempDir("k8s-empty-headers");
    for (let i = 0; i < 10; i++) Fs.writeFileSync(Path.join(emptyFilesDir, `e${i}`), "");
    expect(() =>
      collectArchiveChunks(
        { rootDir: emptyFilesDir, cmd: ["echo"], env: {}, isolation: "kubernetes", timeoutMs: 5000 },
        640 * 1024,
        4096, // 10 headers (5120B) + 1024B trailer > 4096B
      ),
    ).toThrow(/uncompressed bytes/);
  });

  test("wrapper uses positional args, survives TMPDIR wipes, preserves all $ forms through K8s expansion, and retains JUnit tail on >1 MiB stdout", () => {
    const root = makeTempDir("k8s-wrapper");
    const bundleDir = Path.join(root, "bundle");
    const workspaceDir = Path.join(root, "workspace");
    const tmpDir = Path.join(root, "tmp");
    Fs.mkdirSync(bundleDir, { recursive: true });
    Fs.mkdirSync(workspaceDir, { recursive: true });
    Fs.mkdirSync(tmpDir, { recursive: true });

    const archive = createTarGzArchive([
      { path: "msg.txt", content: Buffer.from("hello-from-bundle") },
    ]);
    const mid = Math.max(1, Math.floor(archive.length / 2));
    Fs.writeFileSync(Path.join(bundleDir, "chunk-000"), archive.subarray(0, mid));
    Fs.writeFileSync(Path.join(bundleDir, "chunk-001"), archive.subarray(mid));

    const nonce = "0123456789abcdef0123456789abcdef";
    const wrapperScript = buildShardWrapperScript(10_000, nonce);
    const junit = '<?xml version="1.0"?><testsuites><testsuite name="a"><testcase name="t"/></testsuite></testsuites>';
    const cmd = [
      "/bin/sh",
      "-c",
      `rm -rf "$TMPDIR"/*; cat msg.txt; printf ' %s %s %s' 'a$$b' '$(CI)' '$$(CI)'; dd if=/dev/zero bs=1024 count=1100 2>/dev/null | tr '\\0' 'x'; printf '\\n%s\\n' '${junit}'; echo "warn-on-stderr" >&2; exit 3`,
    ];

    const env = { CI: "1", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpDir };
    const escapedWrapper = escapeK8sCommandArg(wrapperScript);
    const escapedCmd = cmd.map(escapeK8sCommandArg);

    // Run through authentic Kubernetes expansion.Expand before invoking /bin/sh.
    const expandedWrapper = k8sExpandVars(escapedWrapper, env)
      .replaceAll("/testfaf-bundle", bundleDir)
      .replaceAll("/workspace", workspaceDir)
      .replaceAll("/tmp/.testfaf-", Path.join(tmpDir, ".testfaf-"))
      .replaceAll("/tmp/work", Path.join(tmpDir, "work"));
    const expandedArgs = escapedCmd.map((a) => k8sExpandVars(a, env));

    const proc = Bun.spawnSync(["/bin/sh", "-c", expandedWrapper, "testfaf-shard", ...expandedArgs], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(3);

    const parsed = parseShardEnvelope(proc.stdout.toString("utf8"), nonce);
    expect(parsed).not.toBeNull();
    expect(parsed!.exitCode).toBe(3);
    expect(parsed!.timedOut).toBe(false);
    expect(parsed!.stdout.startsWith("hello-from-bundle a$$b $(CI) $$(CI)")).toBe(true);
    expect(parsed!.stdout.trimEnd().endsWith("</testsuites>")).toBe(true);
    expect(parsed!.stdout).toContain(junit);
    expect(parsed!.stderr).toBe("warn-on-stderr\n");

    // If truncation occurred *inside* a giant JUnit XML block, it must be rejected by extractJunit.
    const marker = `__TESTFAF_TRUNCATED_${nonce}__`;
    const damagedXml = `<?xml version="1.0"?><testsuites><testsuite name="a">\n${marker}\n</testsuite></testsuites>`;
    const sanitized = truncateOutputPreservingJunit(damagedXml, marker);
    expect(extractJunit(sanitized).xml).toBeNull();

    // Even when an intact JUnit XML alone exceeds 256 KiB, the preceding runner summary stays preserved.
    const hugeIntactXml = `<?xml version="1.0"?><testsuites><testsuite name="a">${'<testcase name="t"/>'.repeat(16000)}</testsuite></testsuites>`;
    const withSummary = `4000 passed in 1.2s\n${hugeIntactXml}`;
    const preserved = truncateOutputPreservingJunit(withSummary, marker);
    const extracted = extractJunit(preserved);
    expect(extracted.xml).not.toBeNull();
    expect(extracted.rest).toContain("4000 passed in 1.2s");
  });

  test("rewriteShardCommandForPod rewrites server-side localBin/workspace paths and strips excluded target archives", () => {
    const rootDir = "/data/workspaces/ws_123/rev_1";
    const rewritten = rewriteShardCommandForPod(
      [
        "sh",
        "-c",
        "run",
        "sh",
        `${rootDir}/node_modules/.bin/vitest`,
        "run",
        `${rootDir}/test/a.test.ts`,
      ],
      rootDir,
    );
    expect(rewritten[4]).toBe("vitest");
    expect(rewritten[6]).toBe("/workspace/test/a.test.ts");

    const nextest = rewriteShardCommandForPod(
      ["cargo", "nextest", "run", "--archive-file", `${rootDir}/target/nextest.tar.zst`, "--no-tests=pass"],
      rootDir,
    );
    expect(nextest).toEqual(["cargo", "nextest", "run", "--no-tests=pass"]);

    const storybook = rewriteShardCommandForPod(
      ["vitest", "run", `--reporter=${STORYBOOK_REPORTER}`, "a.stories.ts"],
      rootDir,
    );
    expect(storybook[2]?.startsWith("--reporter=data:text/javascript,")).toBe(true);
    expect(storybook[2]).not.toContain(STORYBOOK_REPORTER);

    // Local vendor/bin and Mojo .pixi host binaries rewrite to PATH names.
    expect(rewriteShardCommandForPod([`${rootDir}/vendor/bin/phpunit`, "tests/A.php"], rootDir)).toEqual([
      "phpunit",
      "tests/A.php",
    ]);
    const mojoScript = `export CONDA_PREFIX='${rootDir}/.pixi/envs/default'; export MODULAR_HOME="$CONDA_PREFIX/share/max" PATH="$CONDA_PREFIX/bin:$PATH"\n'${rootDir}/.pixi/envs/default/bin/mojo' run test.mojo`;
    expect(rewriteShardCommandForPod(["sh", "-c", mojoScript], rootDir)[2]).toBe("'mojo' run test.mojo");
  });
});

describe("Kubernetes config, auth resolution & Pod spec hardening", () => {
  test("handles TESTFAF_PORT=tcp://... and TESTFAF_PORT=0, and fails closed on invalid TESTFAF_ALLOWED_ISOLATIONS", () => {
    const prevPort = process.env.TESTFAF_PORT;
    const prevPoll = process.env.TESTFAF_K8S_POLL_INTERVAL_MS;
    const prevAllowed = process.env.TESTFAF_ALLOWED_ISOLATIONS;
    try {
      process.env.TESTFAF_PORT = "tcp://10.96.0.1:8787";
      process.env.TESTFAF_K8S_POLL_INTERVAL_MS = "not-a-number";
      process.env.TESTFAF_ALLOWED_ISOLATIONS = "Kubernetes";
      const cfg = defaultTestfafConfig();
      expect(cfg.port).toBe(8787);
      expect(cfg.kubernetesPollIntervalMs).toBe(250);
      expect(cfg.allowedIsolations).toEqual(["kubernetes"]);

      process.env.TESTFAF_PORT = "0";
      expect(defaultTestfafConfig().port).toBe(0);

      process.env.TESTFAF_ALLOWED_ISOLATIONS = "kubernets";
      expect(() => defaultTestfafConfig()).toThrow(/Invalid TESTFAF_ALLOWED_ISOLATIONS/);

      process.env.TESTFAF_ALLOWED_ISOLATIONS = " , , ";
      expect(() => defaultTestfafConfig()).toThrow(/Invalid TESTFAF_ALLOWED_ISOLATIONS/);
    } finally {
      if (prevPort === undefined) delete process.env.TESTFAF_PORT;
      else process.env.TESTFAF_PORT = prevPort;
      if (prevPoll === undefined) delete process.env.TESTFAF_K8S_POLL_INTERVAL_MS;
      else process.env.TESTFAF_K8S_POLL_INTERVAL_MS = prevPoll;
      if (prevAllowed === undefined) delete process.env.TESTFAF_ALLOWED_ISOLATIONS;
      else process.env.TESTFAF_ALLOWED_ISOLATIONS = prevAllowed;
    }
  });

  test("resolves in-cluster ServiceAccount including IPv6 host bracketing", async () => {
    const saDir = makeTempDir("k8s-sa");
    Fs.writeFileSync(Path.join(saDir, "token"), "sa-jwt-token\n");
    Fs.writeFileSync(Path.join(saDir, "ca.crt"), "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n");
    Fs.writeFileSync(Path.join(saDir, "namespace"), "ci-runners\n");

    const cfg = defaultTestfafConfig({
      kubernetesApiServer: "",
      kubernetesKubeconfig: "",
      kubernetesNamespace: "",
    });
    const conn = await resolveKubernetesConnection(
      cfg,
      { KUBERNETES_SERVICE_HOST: "fd00::1", KUBERNETES_SERVICE_PORT: "443" },
      saDir,
    );
    expect(conn.apiServer).toBe("https://[fd00::1]:443");
    expect(conn.namespace).toBe("ci-runners");
    expect(conn.token).toBe("sa-jwt-token");
    expect(conn.ca).toContain("BEGIN CERTIFICATE");
    expect(conn.rejectUnauthorized).toBe(true);
  });

  test("resolves kubeconfig YAML with strict boolean TLS, mTLS, cached exec plugins, and redacted exec errors", async () => {
    const dir = makeTempDir("k8s-kc");
    const kcPath = Path.join(dir, "config");
    const countFile = Path.join(dir, "exec-count");
    const execScript = Path.join(dir, "cred.sh");
    const failingScript = Path.join(dir, "fail-cred.sh");

    Fs.writeFileSync(
      execScript,
      [
        "#!/bin/sh",
        `echo 1 >> "${countFile}"`,
        `[ -n "$KUBERNETES_EXEC_INFO" ] || exit 2`,
        `printf '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"exec-plugin-token","expirationTimestamp":"2099-01-01T00:00:00Z"}}'`,
      ].join("\n"),
      { mode: 0o755 },
    );
    Fs.writeFileSync(
      failingScript,
      `#!/bin/sh\necho "SECRET_AWS_KEY=leak-me" >&2\nexit 1\n`,
      { mode: 0o755 },
    );

    const caB64 = Buffer.from("MOCK-CA-PEM").toString("base64");
    const certB64 = Buffer.from("MOCK-CLIENT-CERT").toString("base64");
    const keyB64 = Buffer.from("MOCK-CLIENT-KEY").toString("base64");

    Fs.writeFileSync(
      kcPath,
      [
        "apiVersion: v1",
        "kind: Config",
        "current-context: mtls-ctx",
        "clusters:",
        "  - name: dev-cluster",
        "    cluster:",
        "      server: https://10.0.0.10:6443/",
        '      insecure-skip-tls-verify: "false"',
        `      certificate-authority-data: ${caB64}`,
        "contexts:",
        "  - name: mtls-ctx",
        "    context:",
        "      cluster: dev-cluster",
        "      user: mtls-user",
        "      namespace: qa-shards",
        "  - name: exec-ctx",
        "    context:",
        "      cluster: dev-cluster",
        "      user: exec-user",
        "      namespace: prod-shards",
        "  - name: fail-ctx",
        "    context:",
        "      cluster: dev-cluster",
        "      user: fail-user",
        "users:",
        "  - name: mtls-user",
        "    user:",
        `      client-certificate-data: ${certB64}`,
        `      client-key-data: ${keyB64}`,
        "  - name: exec-user",
        "    user:",
        "      exec:",
        `        command: ${execScript}`,
        "  - name: fail-user",
        "    user:",
        "      exec:",
        `        command: ${failingScript}`,
      ].join("\n"),
    );

    const mtlsConn = await resolveKubernetesConnection(
      defaultTestfafConfig({ kubernetesKubeconfig: kcPath, kubernetesNamespace: "" }),
      {},
      "/nonexistent-sa",
    );
    expect(mtlsConn.apiServer).toBe("https://10.0.0.10:6443");
    expect(mtlsConn.namespace).toBe("qa-shards");
    expect(mtlsConn.rejectUnauthorized).toBe(true);
    expect(mtlsConn.cert).toBe("MOCK-CLIENT-CERT");

    const execCfg = defaultTestfafConfig({
      kubernetesKubeconfig: kcPath,
      kubernetesContext: "exec-ctx",
      kubernetesNamespace: "",
    });
    const execConn1 = await resolveKubernetesConnection(execCfg, {}, "/nonexistent-sa");
    const execConn2 = await resolveKubernetesConnection(execCfg, {}, "/nonexistent-sa");
    expect(execConn1.token).toBe("exec-plugin-token");
    expect(execConn2.token).toBe("exec-plugin-token");
    expect(Fs.readFileSync(countFile, "utf8").trim().split("\n").length).toBe(1);

    let errMsg = "";
    try {
      await resolveKubernetesConnection(
        defaultTestfafConfig({ kubernetesKubeconfig: kcPath, kubernetesContext: "fail-ctx" }),
        {},
        "/nonexistent-sa",
      );
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain("failed (exit 1)");
    expect(errMsg).not.toContain("SECRET_AWS_KEY");
  });

  test("buildShardPodSpec enforces Restricted Pod Security defaults and full Kubernetes $ escaping", () => {
    const cfg = defaultTestfafConfig({ kubernetesRuntimeClassName: "gvisor" });
    const pod = buildShardPodSpec({
      podName: "testfaf-shard-abc123",
      namespace: "testfaf-shards",
      shardId: "abc123",
      configMapNames: ["testfaf-shard-abc123-0"],
      wrapperScript: 'echo "$out" && echo "$$(CI)"',
      cmd: ["bun", "test", "-t", "a$$b $(CI)"],
      env: { NODE_ENV: "test", FILTER: "a$$b $(BAR)", "BAD-KEY": "ignored", TMPDIR: "/bad" },
      timeoutMs: 30_000,
      cfg,
    });

    expect(pod.spec.enableServiceLinks).toBe(false);
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.runtimeClassName).toBe("gvisor");
    expect(pod.spec.securityContext).toMatchObject({
      seccompProfile: { type: "RuntimeDefault" },
      runAsNonRoot: true,
    });
    const container = pod.spec.containers[0]!;
    expect(container.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      capabilities: { drop: ["ALL"] },
    });
    // Every `$` is doubled so Kubernetes expansion.Expand restores literal values.
    expect(container.command[2]).toBe('echo "$$out" && echo "$$$$(CI)"');
    expect(container.command.slice(4)).toEqual(["bun", "test", "-t", "a$$$$b $$(CI)"]);
    expect(container.env).toEqual([
      { name: "NODE_ENV", value: "test" },
      { name: "FILTER", value: "a$$$$b $$(BAR)" },
    ]);
  });
});

describe("Kubernetes backend end-to-end via HTTP API", () => {
  test("executes parallel shards, enforces allowedIsolations, retries 429 create/polls, keys cache by image, and cleans up", async () => {
    const dataDir = makeTempDir("testfaf-k8s-e2e");
    const mockK8s = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      failPost429Count: 1,
      failPollCount: 2,
      extraStderr: "kubelet warning: noisy container stderr before wrapper",
    });

    const web = makeWebHandler({
      dataDir,
      maxConcurrency: 4,
      allowedIsolations: ["kubernetes"],
      kubernetesApiServer: mockK8s.url,
      kubernetesToken: mockK8s.token,
      kubernetesNamespace: "testfaf-shards",
      kubernetesImage: "ghcr.io/johnstryder/testfaf:v1",
      kubernetesPollIntervalMs: 25,
    });

    try {
      const health = (await (
        await web.handler(new Request("http://local/health"))
      ).json()) as { kubernetesConfigured: boolean };
      expect(health.kubernetesConfigured).toBe(true);

      const up = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "k8s-parallel-demo",
              files: {
                "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
                "test/a.test.ts": `import { test, expect } from "bun:test"; import { add } from "../src/math.ts"; test("adds", () => { console.error("stderr noise A"); expect(add(1, 2)).toBe(3); });`,
                "test/b.test.ts": `import { test, expect } from "bun:test"; import { add } from "../src/math.ts"; test("adds negatives", () => { console.error("stderr noise B"); expect(add(-2, 5)).toBe(3); });`,
              },
            }),
          }),
        )
      ).json()) as { workspaceId: string };

      // Seed a cached `process` run before enforcing `allowedIsolations: ["kubernetes"]`,
      // proving disallowed isolation is rejected BEFORE cache lookup with the exact error.
      await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* TestOrchestrator;
          const okRun = yield* orch.runTest({ workspaceId: up.workspaceId, isolation: "process" });
          expect(okRun.ok).toBe(true);
        }).pipe(Effect.provide(makeCoreServicesLayer({ dataDir }))),
      );
      const blockedErr = await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* TestOrchestrator;
          return yield* orch.runTest({ workspaceId: up.workspaceId, isolation: "process" }).pipe(
            Effect.flip,
          );
        }).pipe(
          Effect.provide(
            makeCoreServicesLayer({
              dataDir,
              allowedIsolations: ["kubernetes"],
              kubernetesApiServer: mockK8s.url,
              kubernetesToken: mockK8s.token,
              kubernetesNamespace: "testfaf-shards",
            }),
          ),
        ),
      );
      expect(blockedErr._tag).toBe("SandboxError");
      expect(blockedErr.message).toContain('Isolation mode "process" is disabled');

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: up.workspaceId,
              isolation: "kubernetes",
              shards: 2,
            }),
          }),
        )
      ).json()) as {
        ok: boolean;
        isolation: string;
        passed: number;
        failed: number;
        failedTests?: Array<string>;
        shards: Array<{ readyAt?: number; tests?: Array<{ name: string; status: string }> }>;
      };

      expect(run.ok).toBe(true);
      expect(run.isolation).toBe("kubernetes");
      expect(run.passed).toBe(2);
      expect(run.failed).toBe(0);
      expect(run.failedTests).toEqual([]);
      expect(run.shards.length).toBe(2);
      for (const shard of run.shards) {
        expect(typeof shard.readyAt).toBe("number");
        expect(shard.tests?.length).toBe(1);
      }

      const stats = mockK8s.stats();
      expect(stats.createdPodCount).toBe(2);
      expect(stats.remainingPods).toBe(0);
      expect(stats.remainingConfigMaps).toBe(0);

      // Changing the Kubernetes image must invalidate BOTH the shard cache AND affected green_runs.
      const webV2 = makeWebHandler({
        dataDir,
        maxConcurrency: 4,
        allowedIsolations: ["kubernetes"],
        kubernetesApiServer: mockK8s.url,
        kubernetesToken: mockK8s.token,
        kubernetesNamespace: "testfaf-shards",
        kubernetesImage: "ghcr.io/johnstryder/testfaf:v2",
        kubernetesPollIntervalMs: 25,
      });
      try {
        const affectedV2 = (await (
          await webV2.handler(
            new Request("http://local/v0/run_test", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                workspaceId: up.workspaceId,
                mode: "affected",
                isolation: "kubernetes",
                shards: 2,
              }),
            }),
          )
        ).json()) as { ok: boolean; cachedShards: number; executedShards: number; selection: { coverage: string } };
        expect(affectedV2.ok).toBe(true);
        expect(affectedV2.selection.coverage).toBe("full");
        expect(affectedV2.cachedShards).toBe(0);
        expect(affectedV2.executedShards).toBe(2);
      } finally {
        await webV2.dispose();
      }
    } finally {
      await web.dispose();
      mockK8s.server.stop(true);
    }
  });

  test("reports exact failedTests even when a failing test writes to stderr", async () => {
    const dataDir = makeTempDir("testfaf-k8s-fail");
    const mockK8s = startMockK8sApi({ expectedNamespace: "testfaf-shards" });

    const web = makeWebHandler({
      dataDir,
      kubernetesApiServer: mockK8s.url,
      kubernetesToken: mockK8s.token,
      kubernetesNamespace: "testfaf-shards",
      kubernetesPollIntervalMs: 25,
    });

    try {
      const up = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "k8s-fail-demo",
              files: {
                "test/broken.test.ts": `import { test, expect } from "bun:test"; test("fails cleanly", () => { console.error("diagnostic stderr line"); expect(1).toBe(2); });`,
              },
            }),
          }),
        )
      ).json()) as { workspaceId: string };

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: up.workspaceId,
              isolation: "kubernetes",
              noCache: true,
            }),
          }),
        )
      ).json()) as { ok: boolean; failed: number; failedTests?: Array<string> };

      expect(run.ok).toBe(false);
      expect(run.failed).toBe(1);
      expect(run.failedTests).toEqual(["test/broken.test.ts::fails cleanly"]);
      expect(mockK8s.stats().remainingPods).toBe(0);
      expect(mockK8s.stats().remainingConfigMaps).toBe(0);
    } finally {
      await web.dispose();
      mockK8s.server.stop(true);
    }
  });

  test("cleans up on POST 504 with DELETE retries, rejects missing logs on Succeeded Pods, and never returns exit 0 for Failed Pods", async () => {
    const rootDir = makeTempDir("k8s-resilience");
    Fs.writeFileSync(Path.join(rootDir, "a.txt"), "x");

    // 1. POST /pods returns 504 after persisting Pod, and first DELETE returns 500.
    const mockPost504 = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      failPostPodStatus: 504,
      failDeleteCount: 1,
    });
    try {
      await expect(
        executeInKubernetesPod(
          defaultTestfafConfig({
            kubernetesApiServer: mockPost504.url,
            kubernetesToken: mockPost504.token,
            kubernetesNamespace: "testfaf-shards",
            kubernetesPollIntervalMs: 25,
          }),
          { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
        ),
      ).rejects.toThrow(/HTTP 504/);
      expect(mockPost504.stats().remainingPods).toBe(0);
      expect(mockPost504.stats().remainingConfigMaps).toBe(0);
    } finally {
      mockPost504.server.stop(true);
    }

    // 2. Succeeded Pod whose log fetch fails must throw instead of returning exit 0.
    const mockLogFail = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      failLogStatus: 500,
    });
    try {
      await expect(
        executeInKubernetesPod(
          defaultTestfafConfig({
            kubernetesApiServer: mockLogFail.url,
            kubernetesToken: mockLogFail.token,
            kubernetesNamespace: "testfaf-shards",
            kubernetesPollIntervalMs: 25,
          }),
          { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
        ),
      ).rejects.toThrow(/get logs for Pod/);
      expect(mockLogFail.stats().remainingPods).toBe(0);
      expect(mockLogFail.stats().remainingConfigMaps).toBe(0);
    } finally {
      mockLogFail.server.stop(true);
    }

    // 3. Failed Pod with a 0-exit container and missing envelope must still return non-zero.
    const mockFailedZero = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      simulateFailedPod: { exitCode: 0, reason: "SidecarFailed", logs: "" },
    });
    try {
      const res = await executeInKubernetesPod(
        defaultTestfafConfig({
          kubernetesApiServer: mockFailedZero.url,
          kubernetesToken: mockFailedZero.token,
          kubernetesNamespace: "testfaf-shards",
          kubernetesPollIntervalMs: 25,
        }),
        { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("SidecarFailed");
      expect(mockFailedZero.stats().remainingPods).toBe(0);
    } finally {
      mockFailedZero.server.stop(true);
    }

    // 4. Admission/drain/preemption infrastructure failures (OutOfcpu without container status,
    //    or DisruptionTarget / deletionTimestamp) throw backend errors rather than shard failures.
    const mockOutOfCpu = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      simulateFailedPod: {
        reason: "OutOfcpu",
        message: "Pod Node didn't have enough resource: cpu",
        logs: "",
        noContainerStatus: true,
      },
    });
    try {
      await expect(
        executeInKubernetesPod(
          defaultTestfafConfig({
            kubernetesApiServer: mockOutOfCpu.url,
            kubernetesToken: mockOutOfCpu.token,
            kubernetesNamespace: "testfaf-shards",
            kubernetesPollIntervalMs: 25,
          }),
          { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
        ),
      ).rejects.toThrow(/infrastructure failure: pod failed before container ran \(OutOfcpu/);
      expect(mockOutOfCpu.stats().remainingPods).toBe(0);
    } finally {
      mockOutOfCpu.server.stop(true);
    }

    const mockDrained = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      simulateFailedPod: {
        exitCode: 137,
        reason: "Error",
        disruptionReason: "PreemptionByScheduler",
        deletionTimestamp: "2026-12-27T18:00:00Z",
        message: "Preempted by scheduler",
        logs: "",
      },
    });
    try {
      await expect(
        executeInKubernetesPod(
          defaultTestfafConfig({
            kubernetesApiServer: mockDrained.url,
            kubernetesToken: mockDrained.token,
            kubernetesNamespace: "testfaf-shards",
            kubernetesPollIntervalMs: 25,
          }),
          { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
        ),
      ).rejects.toThrow(/infrastructure failure: DisruptionTarget \(PreemptionByScheduler/);
      expect(mockDrained.stats().remainingPods).toBe(0);
    } finally {
      mockDrained.server.stop(true);
    }
  });

  test("fails fast on ImagePullBackOff and reports OOMKilled non-zero exit", async () => {
    const rootDir = makeTempDir("k8s-errors");
    Fs.writeFileSync(Path.join(rootDir, "a.txt"), "x");

    const mockPull = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      simulateWaitingError: {
        reason: "ImagePullBackOff",
        message: 'Back-off pulling image "ghcr.io/missing/image:latest"',
      },
    });
    try {
      await expect(
        executeInKubernetesPod(
          defaultTestfafConfig({
            kubernetesApiServer: mockPull.url,
            kubernetesToken: mockPull.token,
            kubernetesNamespace: "testfaf-shards",
            kubernetesPollIntervalMs: 25,
          }),
          { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
        ),
      ).rejects.toThrow(/ImagePullBackOff/);
      expect(mockPull.stats().remainingPods).toBe(0);
      expect(mockPull.stats().remainingConfigMaps).toBe(0);
    } finally {
      mockPull.server.stop(true);
    }

    const mockOom = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
      simulateFailedPod: {
        exitCode: 137,
        reason: "OOMKilled",
        message: "Container exceeded memory limit",
        logs: "partial output before OOM",
      },
    });
    try {
      const res = await executeInKubernetesPod(
        defaultTestfafConfig({
          kubernetesApiServer: mockOom.url,
          kubernetesToken: mockOom.token,
          kubernetesNamespace: "testfaf-shards",
          kubernetesPollIntervalMs: 25,
        }),
        { rootDir, cmd: ["echo", "hi"], env: {}, isolation: "kubernetes", timeoutMs: 10_000 },
      );
      expect(res.exitCode).toBe(137);
      expect(res.timedOut).toBe(false);
      expect(res.stdout).toContain("partial output before OOM");
      expect(res.stderr).toContain("OOMKilled");
      expect(mockOom.stats().remainingPods).toBe(0);
      expect(mockOom.stats().remainingConfigMaps).toBe(0);
    } finally {
      mockOom.server.stop(true);
    }
  });
});

describe("deploy/kubernetes manifests cross-resource wiring & security invariants", () => {
  const k8sDir = Path.resolve(import.meta.dir, "..", "deploy", "kubernetes");

  const parseYamlDocs = (filePath: string): Array<Record<string, unknown>> =>
    Fs.readFileSync(filePath, "utf8")
      .split(/\n---\s*\n/)
      .map((chunk) => chunk.trim())
      .filter(Boolean)
      .map((chunk) => Bun.YAML.parse(chunk) as Record<string, unknown>);

  test("manifests wire namespaces, RBAC, NetworkPolicy, Deployment, and Service consistently", () => {
    const kustomization = Bun.YAML.parse(
      Fs.readFileSync(Path.join(k8sDir, "kustomization.yaml"), "utf8"),
    ) as { kind: string; namespace?: string; resources: Array<string> };

    // No top-level namespace override that would collapse testfaf-shards into testfaf.
    expect(kustomization.namespace).toBeUndefined();

    const docs = kustomization.resources.flatMap((rel) =>
      parseYamlDocs(Path.join(k8sDir, rel)),
    );

    const namespaces = docs.filter((d) => d.kind === "Namespace") as Array<{
      metadata: { name: string; labels: Record<string, string> };
    }>;
    expect(namespaces.map((n) => n.metadata.name).sort()).toEqual(["testfaf", "testfaf-shards"]);
    for (const ns of namespaces) {
      expect(ns.metadata.labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");
    }

    expect(docs.some((d) => d.kind === "ClusterRole" || d.kind === "ClusterRoleBinding")).toBe(false);
    const sa = docs.find((d) => d.kind === "ServiceAccount") as {
      metadata: { name: string; namespace: string };
    };
    const role = docs.find((d) => d.kind === "Role") as {
      metadata: { name: string; namespace: string };
      rules: Array<{ resources: Array<string>; verbs: Array<string> }>;
    };
    const binding = docs.find((d) => d.kind === "RoleBinding") as {
      metadata: { namespace: string };
      subjects: Array<{ name: string; namespace: string }>;
      roleRef: { name: string };
    };
    const cm = docs.find((d) => d.kind === "ConfigMap") as {
      metadata: { name: string };
      data: Record<string, string>;
    };
    const pvc = docs.find((d) => d.kind === "PersistentVolumeClaim") as {
      metadata: { name: string };
    };
    const svc = docs.find((d) => d.kind === "Service") as {
      spec: { selector: Record<string, string> };
    };
    const netpol = docs.find((d) => d.kind === "NetworkPolicy") as {
      metadata: { namespace: string };
      spec: { podSelector: Record<string, unknown>; ingress: Array<unknown>; egress: Array<unknown> };
    };
    const deploy = docs.find((d) => d.kind === "Deployment") as {
      spec: {
        template: {
          metadata: { labels: Record<string, string> };
          spec: {
            serviceAccountName: string;
            enableServiceLinks: boolean;
            volumes: Array<{ persistentVolumeClaim?: { claimName: string } }>;
            containers: Array<{
              envFrom: Array<{ configMapRef: { name: string } }>;
              env: Array<{ name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; optional?: boolean } } }>;
            }>;
          };
        };
      };
    };

    // Cross-resource wiring checks
    const shardNs = cm.data.TESTFAF_K8S_NAMESPACE ?? "";
    expect(shardNs).toBe("testfaf-shards");
    expect(role.metadata.namespace).toBe(shardNs);
    expect(new Set(role.rules.find((r) => r.resources.includes("pods"))?.verbs)).toEqual(
      new Set(["create", "get", "delete"]),
    );
    expect(new Set(role.rules.find((r) => r.resources.includes("pods/log"))?.verbs)).toEqual(
      new Set(["get"]),
    );
    expect(new Set(role.rules.find((r) => r.resources.includes("configmaps"))?.verbs)).toEqual(
      new Set(["create", "delete"]),
    );
    expect(binding.metadata.namespace).toBe(role.metadata.namespace);
    expect(binding.roleRef.name).toBe(role.metadata.name);
    expect(binding.subjects[0]).toMatchObject({ name: sa.metadata.name, namespace: sa.metadata.namespace });
    expect(netpol.metadata.namespace).toBe(shardNs);
    expect(netpol.spec.podSelector).toEqual({});
    expect(netpol.spec.ingress).toEqual([]);
    expect(netpol.spec.egress).toEqual([]);
    expect(deploy.spec.template.spec.serviceAccountName).toBe(sa.metadata.name);
    expect(deploy.spec.template.spec.enableServiceLinks).toBe(false);
    expect(deploy.spec.template.spec.containers[0]!.envFrom[0]!.configMapRef.name).toBe(cm.metadata.name);
    expect(deploy.spec.template.spec.volumes[0]!.persistentVolumeClaim?.claimName).toBe(pvc.metadata.name);
    expect(deploy.spec.template.metadata.labels).toMatchObject(svc.spec.selector);
    expect(cm.data.TESTFAF_ALLOWED_ISOLATIONS).toBe("kubernetes");

    const portEnv = deploy.spec.template.spec.containers[0]!.env.find((e) => e.name === "TESTFAF_PORT");
    expect(portEnv?.value).toBe("8787");
    const tokenEnv = deploy.spec.template.spec.containers[0]!.env.find((e) => e.name === "TESTFAF_API_TOKEN");
    expect(tokenEnv?.valueFrom?.secretKeyRef?.name).toBe("testfaf-auth");
    expect(tokenEnv?.valueFrom?.secretKeyRef?.optional).not.toBe(true);
  });
});
