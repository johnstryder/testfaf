import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { defaultTestfafConfig } from "../src/config.ts";
import {
  buildShardPodSpec,
  buildShardWrapperScript,
  createTarGzArchive,
  executeInKubernetesPod,
  parseShardEnvelope,
  resolveKubernetesConnection,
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

/**
 * Lightweight mock of the Kubernetes Core v1 API for ConfigMaps and Pods.
 * Actually executes the Pod's shard wrapper command locally against temp directories
 * (rewriting `/testfaf-bundle`, `/workspace`, and `/tmp`) so we exercise the real
 * tar-gz bundle extraction, stdout/stderr envelope framing, JUnit parsing, and cleanup.
 */
interface MockK8sOptions {
  readonly expectedToken?: string;
  readonly expectedNamespace?: string;
  readonly simulateWaitingError?: { readonly reason: string; readonly message: string };
  readonly simulateOomKilled?: boolean;
  readonly extraStderr?: string;
}

const startMockK8sApi = (opts: MockK8sOptions = {}) => {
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

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (opts.expectedToken && req.headers.get("authorization") !== `Bearer ${opts.expectedToken}`) {
        return Response.json({ message: "Unauthorized", reason: "Unauthorized" }, { status: 401 });
      }
      const url = new URL(req.url);
      const ns = opts.expectedNamespace ?? "testfaf";
      const prefix = `/api/v1/namespaces/${ns}`;

      // POST /configmaps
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

      // DELETE /configmaps/:name
      if (req.method === "DELETE" && url.pathname.startsWith(`${prefix}/configmaps/`)) {
        const name = decodeURIComponent(url.pathname.slice(`${prefix}/configmaps/`.length));
        configMaps.delete(name);
        deletedConfigMaps.add(name);
        return Response.json({ status: "Success" });
      }

      // POST /pods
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

        // Execute the container wrapper asynchronously in isolated temp dirs.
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
          const rawScript = container.command[2]!;
          const rewrittenScript = rawScript
            .replaceAll("/testfaf-bundle", bundleDir)
            .replaceAll("/workspace", workspaceDir)
            .replaceAll("/tmp/testfaf.", Path.join(tmpDir, "testfaf."));

          const env: Record<string, string> = { ...process.env } as Record<string, string>;
          for (const e of container.env ?? []) {
            env[e.name] = e.name === "TMPDIR" ? tmpDir : e.value;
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

      // GET /pods/:name/log
      if (req.method === "GET" && url.pathname.startsWith(`${prefix}/pods/`) && url.pathname.endsWith("/log")) {
        const name = decodeURIComponent(
          url.pathname.slice(`${prefix}/pods/`.length, -"/log".length),
        );
        const pod = pods.get(name);
        if (!pod) return Response.json({ message: "Not found" }, { status: 404 });
        return new Response(pod.logs, { status: 200, headers: { "content-type": "text/plain" } });
      }

      // GET /pods/:name
      if (req.method === "GET" && url.pathname.startsWith(`${prefix}/pods/`)) {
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

      // DELETE /pods/:name
      if (req.method === "DELETE" && url.pathname.startsWith(`${prefix}/pods/`)) {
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

describe("Kubernetes archive & envelope utilities", () => {
  test("createTarGzArchive extracts cleanly with system tar including long PAX paths and executable bits", () => {
    const longPath = `packages/${"very-deeply-nested-workspace-dir/".repeat(4)}hello.txt`;
    expect(Buffer.byteLength(longPath, "utf8")).toBeGreaterThan(100);

    const binaryBytes = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x89, 0x50, 0x4e, 0x47]);
    const archive = createTarGzArchive([
      { path: "src/add.ts", content: Buffer.from("export const add = (a: number, b: number) => a + b;\n") },
      { path: "bin/run.sh", content: Buffer.from("#!/bin/sh\necho ok\n"), mode: 0o755 },
      { path: "data/blob.bin", content: binaryBytes },
      { path: longPath, content: Buffer.from("deep content\n") },
    ]);

    const extractDir = makeTempDir("tar-extract");
    const proc = Bun.spawnSync(["tar", "-xzf", "-", "-C", extractDir], {
      stdin: archive,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(Fs.readFileSync(Path.join(extractDir, "src/add.ts"), "utf8")).toContain("export const add");
    expect(Fs.readFileSync(Path.join(extractDir, longPath), "utf8")).toBe("deep content\n");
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

    expect(() =>
      createTarGzArchive([{ path: "../escape.txt", content: Buffer.from("nope") }]),
    ).toThrow(/Unsafe archive file path/);
    expect(() =>
      createTarGzArchive([{ path: "/etc/passwd", content: Buffer.from("nope") }]),
    ).toThrow(/Unsafe archive file path/);
  });

  test("wrapper script preserves separate stdout, stderr, and exit code across multi-chunk bundles", () => {
    const root = makeTempDir("k8s-wrapper");
    const bundleDir = Path.join(root, "bundle");
    const workspaceDir = Path.join(root, "workspace");
    const tmpDir = Path.join(root, "tmp");
    Fs.mkdirSync(bundleDir, { recursive: true });
    Fs.mkdirSync(workspaceDir, { recursive: true });
    Fs.mkdirSync(tmpDir, { recursive: true });

    const archive = createTarGzArchive([
      { path: "msg.txt", content: Buffer.from("hello-from-multi-chunk") },
    ]);
    // Split archive into two chunks to prove `cat chunk-* | tar -xzf -` reassembles properly.
    const mid = Math.max(1, Math.floor(archive.length / 2));
    Fs.writeFileSync(Path.join(bundleDir, "chunk-000"), archive.subarray(0, mid));
    Fs.writeFileSync(Path.join(bundleDir, "chunk-001"), archive.subarray(mid));

    const nonce = "0123456789abcdef0123456789abcdef";
    const script = buildShardWrapperScript(
      ["/bin/sh", "-c", 'cat msg.txt; echo "warn-on-stderr" >&2; exit 3'],
      10_000,
      nonce,
    )
      .replaceAll("/testfaf-bundle", bundleDir)
      .replaceAll("/workspace", workspaceDir)
      .replaceAll("/tmp/testfaf.", Path.join(tmpDir, "testfaf."));

    const proc = Bun.spawnSync(["/bin/sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(3);

    const parsed = parseShardEnvelope(proc.stdout.toString("utf8"), nonce);
    expect(parsed).not.toBeNull();
    expect(parsed!.exitCode).toBe(3);
    expect(parsed!.stdout).toBe("hello-from-multi-chunk");
    expect(parsed!.stderr).toBe("warn-on-stderr\n");
  });
});

describe("Kubernetes connection resolution & Pod spec hardening", () => {
  test("resolves in-cluster ServiceAccount including IPv6 host bracketing", () => {
    const saDir = makeTempDir("k8s-sa");
    Fs.writeFileSync(Path.join(saDir, "token"), "sa-jwt-token\n");
    Fs.writeFileSync(Path.join(saDir, "ca.crt"), "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n");
    Fs.writeFileSync(Path.join(saDir, "namespace"), "ci-runners\n");

    const cfg = defaultTestfafConfig({
      kubernetesApiServer: "",
      kubernetesKubeconfig: "",
      kubernetesNamespace: "",
    });
    const conn = resolveKubernetesConnection(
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

  test("resolves kubeconfig YAML with context selection, mTLS certs, and exec credential plugins", () => {
    const dir = makeTempDir("k8s-kc");
    const kcPath = Path.join(dir, "config");
    const execScript = Path.join(dir, "cred.sh");
    Fs.writeFileSync(
      execScript,
      `#!/bin/sh\nprintf '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"exec-plugin-token"}}'\n`,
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
        "users:",
        "  - name: mtls-user",
        "    user:",
        `      client-certificate-data: ${certB64}`,
        `      client-key-data: ${keyB64}`,
        "  - name: exec-user",
        "    user:",
        "      exec:",
        `        command: ${execScript}`,
      ].join("\n"),
    );

    const mtlsConn = resolveKubernetesConnection(
      defaultTestfafConfig({ kubernetesKubeconfig: kcPath, kubernetesNamespace: "" }),
      {},
      "/nonexistent-sa",
    );
    expect(mtlsConn.apiServer).toBe("https://10.0.0.10:6443");
    expect(mtlsConn.namespace).toBe("qa-shards");
    expect(mtlsConn.ca).toBe("MOCK-CA-PEM");
    expect(mtlsConn.cert).toBe("MOCK-CLIENT-CERT");
    expect(mtlsConn.key).toBe("MOCK-CLIENT-KEY");

    const execConn = resolveKubernetesConnection(
      defaultTestfafConfig({
        kubernetesKubeconfig: kcPath,
        kubernetesContext: "exec-ctx",
        kubernetesNamespace: "",
      }),
      {},
      "/nonexistent-sa",
    );
    expect(execConn.namespace).toBe("prod-shards");
    expect(execConn.token).toBe("exec-plugin-token");
  });

  test("buildShardPodSpec enforces least-privilege security defaults and optional RuntimeClass", () => {
    const cfg = defaultTestfafConfig({
      kubernetesImage: "ghcr.io/example/custom-runner:v1",
      kubernetesRuntimeClassName: "gvisor",
      kubernetesImagePullSecret: "regcred",
      kubernetesServiceAccount: "shard-sa",
      kubernetesCpuRequest: "1",
      kubernetesCpuLimit: "4",
      kubernetesMemoryRequest: "1Gi",
      kubernetesMemoryLimit: "4Gi",
    });

    const pod = buildShardPodSpec({
      podName: "testfaf-shard-abc123",
      namespace: "testfaf",
      shardId: "abc123",
      shardIndex: 2,
      configMapNames: ["testfaf-shard-abc123-0", "testfaf-shard-abc123-1"],
      wrapperScript: "echo ok",
      env: { NODE_ENV: "test", "BAD-KEY": "ignored" },
      timeoutMs: 30_000,
      cfg,
    });

    expect(pod.spec.restartPolicy).toBe("Never");
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.runtimeClassName).toBe("gvisor");
    expect(pod.spec.imagePullSecrets).toEqual([{ name: "regcred" }]);
    expect(pod.spec.serviceAccountName).toBe("shard-sa");
    expect(pod.spec.securityContext).toEqual({ seccompProfile: { type: "RuntimeDefault" } });

    const container = pod.spec.containers[0]!;
    expect(container.image).toBe("ghcr.io/example/custom-runner:v1");
    expect(container.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    });
    expect(container.env.map((e) => e.name)).toEqual(["NODE_ENV", "TMPDIR"]);
    expect(container.resources).toEqual({
      requests: { cpu: "1", memory: "1Gi" },
      limits: { cpu: "4", memory: "4Gi" },
    });
    expect(pod.spec.volumes[0]).toEqual({
      name: "bundle",
      projected: {
        sources: [
          { configMap: { name: "testfaf-shard-abc123-0" } },
          { configMap: { name: "testfaf-shard-abc123-1" } },
        ],
      },
    });
  });
});

describe("Kubernetes backend end-to-end via HTTP API & MCP", () => {
  test("executes parallel shards in ephemeral Pods, separates JUnit stdout from stderr, and cleans up all resources", async () => {
    const dataDir = makeTempDir("testfaf-k8s-e2e");
    const mockK8s = startMockK8sApi({
      expectedToken: "k8s-test-token",
      expectedNamespace: "testfaf-ci",
      extraStderr: "kubelet warning: noisy container stderr before wrapper",
    });

    const web = makeWebHandler({
      dataDir,
      maxConcurrency: 4,
      kubernetesApiServer: mockK8s.url,
      kubernetesToken: "k8s-test-token",
      kubernetesNamespace: "testfaf-ci",
      kubernetesPollIntervalMs: 25,
    });

    try {
      const health = (await (
        await web.handler(new Request("http://local/health"))
      ).json()) as { kubernetesConfigured: boolean };
      expect(health.kubernetesConfigured).toBe(true);

      // Verify MCP tools advertise `kubernetes` isolation.
      const mcpRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
        )
      ).json()) as {
        result: { tools: Array<{ name: string; inputSchema: { properties: { isolation?: { enum: Array<string> } } } }> };
      };
      for (const toolName of ["run_test", "send_code_diff", "mutate_diff"]) {
        const tool = mcpRes.result.tools.find((t) => t.name === toolName);
        expect(tool?.inputSchema.properties.isolation?.enum).toContain("kubernetes");
      }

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
      expect(stats.deletedPods).toBe(2);
      expect(stats.deletedConfigMaps).toBe(2);
    } finally {
      await web.dispose();
      mockK8s.server.stop(true);
    }
  });

  test("reports exact failedTests even when a failing test writes to stderr", async () => {
    const dataDir = makeTempDir("testfaf-k8s-fail");
    const mockK8s = startMockK8sApi({ expectedNamespace: "testfaf" });

    const web = makeWebHandler({
      dataDir,
      kubernetesApiServer: mockK8s.url,
      kubernetesNamespace: "testfaf",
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

  test("fails fast on ImagePullBackOff and still cleans up Pod and ConfigMap", async () => {
    const mockK8s = startMockK8sApi({
      expectedNamespace: "testfaf",
      simulateWaitingError: {
        reason: "ImagePullBackOff",
        message: 'Back-off pulling image "ghcr.io/missing/image:latest"',
      },
    });
    const rootDir = makeTempDir("k8s-pull-err");
    Fs.writeFileSync(Path.join(rootDir, "a.txt"), "x");

    try {
      await expect(
        executeInKubernetesPod(
          defaultTestfafConfig({
            kubernetesApiServer: mockK8s.url,
            kubernetesNamespace: "testfaf",
            kubernetesPollIntervalMs: 25,
          }),
          {
            rootDir,
            cmd: ["echo", "hi"],
            env: {},
            isolation: "kubernetes",
            timeoutMs: 10_000,
          },
        ),
      ).rejects.toThrow(/ImagePullBackOff/);

      const stats = mockK8s.stats();
      expect(stats.createdPodCount).toBe(1);
      expect(stats.remainingPods).toBe(0);
      expect(stats.remainingConfigMaps).toBe(0);
    } finally {
      mockK8s.server.stop(true);
    }
  });

  test("falls back cleanly to container termination status on OOMKilled", async () => {
    const mockK8s = startMockK8sApi({
      expectedNamespace: "testfaf",
      simulateOomKilled: true,
    });
    const rootDir = makeTempDir("k8s-oom");
    Fs.writeFileSync(Path.join(rootDir, "a.txt"), "x");

    try {
      const res = await executeInKubernetesPod(
        defaultTestfafConfig({
          kubernetesApiServer: mockK8s.url,
          kubernetesNamespace: "testfaf",
          kubernetesPollIntervalMs: 25,
        }),
        {
          rootDir,
          cmd: ["echo", "hi"],
          env: {},
          isolation: "kubernetes",
          timeoutMs: 10_000,
        },
      );

      expect(res.exitCode).toBe(137);
      expect(res.timedOut).toBe(false);
      expect(res.stdout).toContain("partial output before OOM");
      expect(res.stderr).toContain("OOMKilled");
      expect(mockK8s.stats().remainingPods).toBe(0);
      expect(mockK8s.stats().remainingConfigMaps).toBe(0);
    } finally {
      mockK8s.server.stop(true);
    }
  });
});

describe("deploy/kubernetes manifests", () => {
  const k8sDir = Path.resolve(import.meta.dir, "..", "deploy", "kubernetes");

  const parseYamlDocs = (filePath: string): Array<Record<string, unknown>> => {
    const raw = Fs.readFileSync(filePath, "utf8");
    return raw
      .split(/\n---\s*\n/)
      .map((chunk) => chunk.trim())
      .filter(Boolean)
      .map((chunk) => Bun.YAML.parse(chunk) as Record<string, unknown>);
  };

  test("kustomization.yaml references valid, least-privilege Kubernetes manifests", () => {
    const kustomization = Bun.YAML.parse(
      Fs.readFileSync(Path.join(k8sDir, "kustomization.yaml"), "utf8"),
    ) as { kind: string; namespace: string; resources: Array<string> };

    expect(kustomization.kind).toBe("Kustomization");
    expect(kustomization.namespace).toBe("testfaf");
    expect(kustomization.resources.length).toBeGreaterThanOrEqual(6);

    const docs: Array<Record<string, unknown>> = [];
    for (const rel of kustomization.resources) {
      const fullPath = Path.join(k8sDir, rel);
      expect(Fs.existsSync(fullPath), rel).toBe(true);
      docs.push(...parseYamlDocs(fullPath));
    }

    const kinds = docs.map((d) => d.kind);
    expect(kinds).toContain("Namespace");
    expect(kinds).toContain("ServiceAccount");
    expect(kinds).toContain("Role");
    expect(kinds).toContain("RoleBinding");
    expect(kinds).toContain("ConfigMap");
    expect(kinds).toContain("PersistentVolumeClaim");
    expect(kinds).toContain("Deployment");
    expect(kinds).toContain("Service");
    // RBAC must stay namespace-scoped (never ClusterRole).
    expect(kinds).not.toContain("ClusterRole");
    expect(kinds).not.toContain("ClusterRoleBinding");

    const deployment = docs.find((d) => d.kind === "Deployment") as {
      spec: {
        replicas: number;
        strategy: { type: string };
        template: {
          spec: {
            serviceAccountName: string;
            securityContext: { runAsNonRoot: boolean; runAsUser: number };
            containers: Array<{
              ports: Array<{ containerPort: number }>;
              readinessProbe: { httpGet: { path: string } };
              livenessProbe: { httpGet: { path: string } };
            }>;
          };
        };
      };
    };
    expect(deployment.spec.replicas).toBe(1);
    expect(deployment.spec.strategy.type).toBe("Recreate");
    expect(deployment.spec.template.spec.serviceAccountName).toBe("testfaf");
    expect(deployment.spec.template.spec.securityContext.runAsNonRoot).toBe(true);
    expect(deployment.spec.template.spec.securityContext.runAsUser).toBe(1000);
    expect(deployment.spec.template.spec.containers[0]!.ports[0]!.containerPort).toBe(8787);
    expect(deployment.spec.template.spec.containers[0]!.readinessProbe.httpGet.path).toBe("/health");
    expect(deployment.spec.template.spec.containers[0]!.livenessProbe.httpGet.path).toBe("/health");
  });
});
