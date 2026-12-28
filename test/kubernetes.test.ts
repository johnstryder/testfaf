import { afterAll, describe, expect, test } from "bun:test";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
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
import { makeWebHandler } from "../src/server.ts";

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

interface MockK8sOptions {
  readonly expectedToken?: string;
  readonly expectedNamespace?: string;
  readonly simulateWaitingError?: { readonly reason: string; readonly message: string };
  readonly simulateOomKilled?: boolean;
  readonly failPollCount?: number;
  readonly failPostPodStatus?: number;
  readonly failDeleteCount?: number;
  readonly failLogStatus?: number;
  readonly extraStderr?: string;
}

/**
 * Loopback-only, authenticated mock of the Kubernetes Core v1 API.
 * Executes the Pod's real `/bin/sh -c` wrapper script inside temp dirs with a minimal
 * allowlisted environment and unescapes Kubernetes `$$(` syntax like kubelet.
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
          // Simulate apiserver persisting the Pod before the HTTP response times out (504).
          pods.set(podName, {
            spec: body.spec,
            phase: "Pending",
            logs: "",
            polls: 0,
          });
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

        if (opts.simulateOomKilled) {
          pods.set(podName, {
            spec: body.spec,
            phase: "Failed",
            terminated: { exitCode: 137, reason: "OOMKilled", message: "Container exceeded memory limit" },
            logs: "partial output before OOM",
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
          // Unescape Kubernetes `$$(` syntax just like kubelet before invoking `/bin/sh -c`.
          const kubeletScript = container.command[2]!.replace(/\$\$\(/g, () => "$(");
          const rewrittenScript = kubeletScript
            .replaceAll("/testfaf-bundle", bundleDir)
            .replaceAll("/workspace", workspaceDir)
            .replaceAll("/tmp/.testfaf-", Path.join(tmpDir, ".testfaf-"))
            .replaceAll("/tmp/work", Path.join(tmpDir, "work"));

          const env: Record<string, string> = {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmpDir,
          };
          for (const e of container.env ?? []) {
            env[e.name] = e.value.replace(/\$\$\(/g, () => "$(");
          }

          podEntry.phase = "Running";
          const proc = Bun.spawn(["/bin/sh", "-c", rewrittenScript], {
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
        return Response.json({
          metadata: { name, namespace: ns },
          status: {
            phase: pod.phase,
            containerStatuses: [{ name: "shard", state }],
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
    // 101-255 bytes uses ustar prefix; >255 bytes with UTF-8 uses PAX + ASCII fallback.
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

  test("collectArchiveChunks blocks leaf and directory symlink escapes even in large (>250 files) closure mode and splits chunks", () => {
    const outsideDir = makeTempDir("k8s-outside-secret");
    const secretFile = Path.join(outsideDir, "token");
    Fs.writeFileSync(secretFile, "SUPER-SECRET-SA-TOKEN");

    const repoDir = makeTempDir("k8s-symlink-repo");
    Fs.mkdirSync(Path.join(repoDir, "src"), { recursive: true });
    Fs.mkdirSync(Path.join(repoDir, "test"), { recursive: true });
    // Create >250 filler files so collectArchiveChunks enters collectShardClosure mode.
    for (let i = 0; i < 260; i++) {
      Fs.writeFileSync(Path.join(repoDir, "src", `f${i}.ts`), `export const n${i} = ${i};\n`);
    }
    Fs.symlinkSync(secretFile, Path.join(repoDir, "package.json"));
    Fs.symlinkSync(outsideDir, Path.join(repoDir, "linked-dir"));
    Fs.writeFileSync(
      Path.join(repoDir, "test", "a.test.ts"),
      `import "../linked-dir/token";\nexport const ok = true;\n`,
    );

    // Use a small chunk size to exercise real production chunk splitting.
    const chunks = collectArchiveChunks(
      {
        rootDir: repoDir,
        cmd: ["bun", "test"],
        env: {},
        isolation: "kubernetes",
        timeoutMs: 10_000,
        shardFiles: ["test/a.test.ts"],
      },
      128,
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]!.key).toBe("chunk-000");
    expect(chunks[1]!.key).toBe("chunk-001");

    const combined = Buffer.concat(chunks.map((c) => Buffer.from(c.base64, "base64")));
    const extractDir = makeTempDir("k8s-symlink-extract");
    const proc = Bun.spawnSync(["tar", "-xzf", "-", "-C", extractDir], {
      stdin: combined,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(Fs.existsSync(Path.join(extractDir, "test/a.test.ts"))).toBe(true);
    expect(Fs.existsSync(Path.join(extractDir, "package.json"))).toBe(false);
    expect(Fs.existsSync(Path.join(extractDir, "linked-dir/token"))).toBe(false);
  });

  test("wrapper isolates capture files from TMPDIR wipes, handles K8s $(VAR) escaping, and preserves JUnit on truncation", () => {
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
    const rawScript = buildShardWrapperScript(
      [
        "/bin/sh",
        "-c",
        `rm -rf "$TMPDIR"/*; cat msg.txt; printf ' %s' '$(LITERAL)'; echo "warn-on-stderr" >&2; exit 3`,
      ],
      10_000,
      nonce,
    );
    // Verify K8s command escaping turns `$(` into `$$(`.
    const escaped = escapeK8sCommandArg(rawScript);
    expect(escaped).toContain("$$(LITERAL)");

    // Simulate kubelet unescaping `$$(` back to `$(` before execution.
    const script = escaped
      .replace(/\$\$\(/g, () => "$(")
      .replaceAll("/testfaf-bundle", bundleDir)
      .replaceAll("/workspace", workspaceDir)
      .replaceAll("/tmp/.testfaf-", Path.join(tmpDir, ".testfaf-"))
      .replaceAll("/tmp/work", Path.join(tmpDir, "work"));

    const proc = Bun.spawnSync(["/bin/sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(3);

    const parsed = parseShardEnvelope(proc.stdout.toString("utf8"), nonce);
    expect(parsed).not.toBeNull();
    expect(parsed!.exitCode).toBe(3);
    expect(parsed!.timedOut).toBe(false);
    expect(parsed!.stdout).toBe("hello-from-bundle $(LITERAL)");
    expect(parsed!.stderr).toBe("warn-on-stderr\n");

    // Verify trailing JUnit XML survives stdout truncation.
    const junit = '<?xml version="1.0"?><testsuites><testsuite name="a"><testcase name="t"/></testsuite></testsuites>';
    const hugeStdout = `${"x".repeat(300_000)}\n${junit}`;
    const truncated = truncateOutputPreservingJunit(hugeStdout);
    expect(truncated.endsWith("</testsuites>")).toBe(true);
    expect(truncated).toContain(junit);
  });

  test("rewriteShardCommandForPod rewrites server-side localBin and workspace paths", () => {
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
  });
});

describe("Kubernetes config, auth resolution & Pod spec hardening", () => {
  test("ignores Kubernetes service-link TESTFAF_PORT=tcp://... and invalid poll intervals", () => {
    const prevPort = process.env.TESTFAF_PORT;
    const prevPoll = process.env.TESTFAF_K8S_POLL_INTERVAL_MS;
    try {
      process.env.TESTFAF_PORT = "tcp://10.96.0.1:8787";
      process.env.TESTFAF_K8S_POLL_INTERVAL_MS = "not-a-number";
      const cfg = defaultTestfafConfig();
      expect(cfg.port).toBe(8787);
      expect(cfg.kubernetesPollIntervalMs).toBe(250);
    } finally {
      if (prevPort === undefined) delete process.env.TESTFAF_PORT;
      else process.env.TESTFAF_PORT = prevPort;
      if (prevPoll === undefined) delete process.env.TESTFAF_K8S_POLL_INTERVAL_MS;
      else process.env.TESTFAF_K8S_POLL_INTERVAL_MS = prevPoll;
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
    expect(mtlsConn.rejectUnauthorized).toBe(true); // quoted "false" must NOT disable TLS verify
    expect(mtlsConn.cert).toBe("MOCK-CLIENT-CERT");

    // Second call hits the exec credential cache instead of spawning again.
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

    // Failed exec plugin must NOT leak stderr contents.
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

  test("buildShardPodSpec enforces Restricted Pod Security defaults and disables service links", () => {
    const cfg = defaultTestfafConfig({
      kubernetesRuntimeClassName: "gvisor",
    });

    const pod = buildShardPodSpec({
      podName: "testfaf-shard-abc123",
      namespace: "testfaf-shards",
      shardId: "abc123",
      configMapNames: ["testfaf-shard-abc123-0"],
      wrapperScript: "echo $(FOO)",
      env: { NODE_ENV: "test", FILTER: "$(BAR)", "BAD-KEY": "ignored", TMPDIR: "/bad" },
      timeoutMs: 30_000,
      cfg,
    });

    expect(pod.spec.enableServiceLinks).toBe(false);
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.runtimeClassName).toBe("gvisor");
    expect(pod.spec.securityContext).toEqual({
      seccompProfile: { type: "RuntimeDefault" },
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
    });
    const container = pod.spec.containers[0]!;
    expect(container.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(container.env).toEqual([
      { name: "NODE_ENV", value: "test" },
      { name: "FILTER", value: "$$(BAR)" },
    ]);
    expect(container.command[2]).toBe("echo $$(FOO)");
    expect(pod.spec.volumes[1]).toEqual({ name: "workspace", emptyDir: { sizeLimit: "1Gi" } });
    expect(pod.spec.volumes[2]).toEqual({ name: "tmp", emptyDir: { sizeLimit: "1Gi" } });
  });
});

describe("Kubernetes backend end-to-end via HTTP API", () => {
  test("executes parallel shards, enforces allowedIsolations, retries transient 429 polls, and cleans up all resources", async () => {
    const dataDir = makeTempDir("testfaf-k8s-e2e");
    const mockK8s = startMockK8sApi({
      expectedNamespace: "testfaf-shards",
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

      // Disallowed `process` isolation must be rejected by `allowedIsolations`.
      const blockedRes = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: up.workspaceId,
            isolation: "process",
          }),
        }),
      );
      expect(blockedRes.status).toBe(500);

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: up.workspaceId,
              isolation: "kubernetes",
              shards: 2,
              noCache: true,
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
      expect(stats.createdConfigMapCount).toBe(2);
      expect(stats.remainingPods).toBe(0);
      expect(stats.remainingConfigMaps).toBe(0);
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

  test("cleans up leaked Pod on POST 504 with DELETE retries, and fails instead of false green on log fetch failure", async () => {
    const rootDir = makeTempDir("k8s-cleanup-resilience");
    Fs.writeFileSync(Path.join(rootDir, "a.txt"), "x");

    // Case 1: POST /pods returns 504 after persisting Pod, and first DELETE returns 500.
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

    // Case 2: Succeeded Pod whose log fetch fails must throw instead of returning exit 0.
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
  });

  test("fails fast on ImagePullBackOff and falls back cleanly on OOMKilled", async () => {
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
      simulateOomKilled: true,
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

  test("manifests enforce namespace isolation, RBAC least privilege, service-link protection, and cross-resource references", () => {
    const kustomization = Bun.YAML.parse(
      Fs.readFileSync(Path.join(k8sDir, "kustomization.yaml"), "utf8"),
    ) as { kind: string; namespace?: string; resources: Array<string> };

    expect(kustomization.kind).toBe("Kustomization");
    // Must NOT set a global namespace override that would collapse testfaf-shards into testfaf.
    expect(kustomization.namespace).toBeUndefined();

    const docs = kustomization.resources.flatMap((rel) =>
      parseYamlDocs(Path.join(k8sDir, rel)),
    );

    const namespaces = docs.filter((d) => d.kind === "Namespace") as Array<{
      metadata: { name: string; labels: Record<string, string> };
    }>;
    const serverNs = namespaces.find((n) => n.metadata.name === "testfaf");
    const shardNs = namespaces.find((n) => n.metadata.name === "testfaf-shards");
    expect(serverNs?.metadata.labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");
    expect(shardNs?.metadata.labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");

    // RBAC must be strictly scoped to testfaf-shards with no ClusterRole or unused verbs.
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
    expect(role.metadata.namespace).toBe("testfaf-shards");
    expect(binding.metadata.namespace).toBe("testfaf-shards");
    expect(binding.roleRef.name).toBe(role.metadata.name);
    expect(binding.subjects[0]).toMatchObject({ name: sa.metadata.name, namespace: sa.metadata.namespace });
    expect(role.rules.find((r) => r.resources.includes("pods"))?.verbs).toEqual(["create", "get", "delete"]);
    expect(role.rules.find((r) => r.resources.includes("configmaps"))?.verbs).toEqual(["create", "delete"]);

    // NetworkPolicy locks down shard Pods in testfaf-shards.
    const netpol = docs.find((d) => d.kind === "NetworkPolicy") as {
      metadata: { namespace: string };
      spec: { policyTypes: Array<string>; ingress: Array<unknown>; egress: Array<unknown> };
    };
    expect(netpol.metadata.namespace).toBe("testfaf-shards");
    expect(netpol.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(netpol.spec.ingress).toEqual([]);
    expect(netpol.spec.egress).toEqual([]);

    // ConfigMap, PVC, Service, and Deployment wire together cleanly with security invariants.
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
    const deploy = docs.find((d) => d.kind === "Deployment") as {
      spec: {
        strategy: { type: string };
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

    expect(cm.data.TESTFAF_ALLOWED_ISOLATIONS).toBe("kubernetes");
    expect(cm.data.TESTFAF_K8S_NAMESPACE).toBe("testfaf-shards");
    expect(deploy.spec.strategy.type).toBe("Recreate");
    expect(deploy.spec.template.spec.enableServiceLinks).toBe(false);
    expect(deploy.spec.template.spec.serviceAccountName).toBe(sa.metadata.name);
    expect(deploy.spec.template.spec.containers[0]!.envFrom[0]!.configMapRef.name).toBe(cm.metadata.name);
    expect(deploy.spec.template.spec.volumes[0]!.persistentVolumeClaim?.claimName).toBe(pvc.metadata.name);
    expect(deploy.spec.template.metadata.labels).toMatchObject(svc.spec.selector);

    const portEnv = deploy.spec.template.spec.containers[0]!.env.find((e) => e.name === "TESTFAF_PORT");
    expect(portEnv?.value).toBe("8787");
    const tokenEnv = deploy.spec.template.spec.containers[0]!.env.find((e) => e.name === "TESTFAF_API_TOKEN");
    expect(tokenEnv?.valueFrom?.secretKeyRef?.name).toBe("testfaf-auth");
    expect(tokenEnv?.valueFrom?.secretKeyRef?.optional).not.toBe(true);
  });
});
