import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Zlib from "node:zlib";
import { IN_CLUSTER_SA_DIR, type TestfafConfigData } from "../config.ts";
import { walkFiles } from "../services/detector.ts";
import { collectShardClosure } from "../services/graph.ts";
import type { SandboxExecRequest, SandboxExecResult } from "./backend.ts";

const MAX_INLINE_FILES = 250;
/** Keep each ConfigMap well under etcd's 1 MiB object limit after base64 + JSON overhead. */
export const MAX_CONFIGMAP_RAW_BYTES = 640 * 1024;
const MAX_TOTAL_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_CONTAINER_OUTPUT_BYTES = 1024 * 1024;
const MAX_RETURNED_OUTPUT_CHARS = 256 * 1024;

const FATAL_WAITING_REASONS = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
  "RunContainerError",
]);

export interface KubernetesConnection {
  readonly apiServer: string;
  readonly namespace: string;
  readonly token?: string;
  readonly basicAuth?: string;
  readonly ca?: string;
  readonly cert?: string;
  readonly key?: string;
  readonly rejectUnauthorized: boolean;
}

export interface TarEntry {
  readonly path: string;
  readonly content: Buffer;
  readonly mode?: number;
}

export interface ParsedShardEnvelope {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface KubeconfigClusterEntry {
  readonly name?: string;
  readonly cluster?: {
    readonly server?: string;
    readonly "certificate-authority-data"?: string;
    readonly "certificate-authority"?: string;
    readonly "insecure-skip-tls-verify"?: boolean;
  };
}

interface KubeconfigContextEntry {
  readonly name?: string;
  readonly context?: {
    readonly cluster?: string;
    readonly user?: string;
    readonly namespace?: string;
  };
}

interface KubeconfigExecConfig {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: ReadonlyArray<{ readonly name?: string; readonly value?: string }>;
}

interface KubeconfigUserEntry {
  readonly name?: string;
  readonly user?: {
    readonly token?: string;
    readonly tokenFile?: string;
    readonly username?: string;
    readonly password?: string;
    readonly "client-certificate-data"?: string;
    readonly "client-certificate"?: string;
    readonly "client-key-data"?: string;
    readonly "client-key"?: string;
    readonly exec?: KubeconfigExecConfig;
  };
}

interface KubeconfigDoc {
  readonly "current-context"?: string;
  readonly clusters?: ReadonlyArray<KubeconfigClusterEntry>;
  readonly contexts?: ReadonlyArray<KubeconfigContextEntry>;
  readonly users?: ReadonlyArray<KubeconfigUserEntry>;
}

interface K8sContainerState {
  readonly waiting?: { readonly reason?: string; readonly message?: string };
  readonly running?: { readonly startedAt?: string };
  readonly terminated?: {
    readonly exitCode?: number;
    readonly reason?: string;
    readonly message?: string;
    readonly startedAt?: string;
  };
}

interface K8sPodStatus {
  readonly phase?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly conditions?: ReadonlyArray<{
    readonly type?: string;
    readonly status?: string;
    readonly reason?: string;
    readonly message?: string;
  }>;
  readonly containerStatuses?: ReadonlyArray<{
    readonly name?: string;
    readonly state?: K8sContainerState;
  }>;
}

interface K8sPodObject {
  readonly metadata?: { readonly name?: string; readonly namespace?: string };
  readonly status?: K8sPodStatus;
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const truncateText = (text: string): string =>
  text.length <= MAX_RETURNED_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_RETURNED_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_RETURNED_OUTPUT_CHARS} chars]`;

const normalizeRelPath = (rel: string): string => {
  const cleaned = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !cleaned ||
    cleaned.startsWith("/") ||
    cleaned.includes("\0") ||
    cleaned.split("/").some((seg) => seg === "..")
  ) {
    throw new Error(`Unsafe archive file path: ${rel}`);
  }
  return cleaned;
};

const writeOctal = (buf: Buffer, offset: number, length: number, value: number): void => {
  const octal = value.toString(8).padStart(length - 1, "0");
  buf.write(octal.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
};

const createTarHeader = (
  name: string,
  size: number,
  mode: number,
  typeflag: "0" | "x",
): Buffer => {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  // Checksum field is filled with spaces during computation.
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
};

const createPaxPathRecord = (filePath: string): Buffer => {
  const suffix = ` path=${filePath}\n`;
  let totalLen = Buffer.byteLength(suffix, "utf8") + 1;
  while (Buffer.byteLength(`${totalLen}${suffix}`, "utf8") !== totalLen) {
    totalLen = Buffer.byteLength(`${totalLen}${suffix}`, "utf8");
  }
  return Buffer.from(`${totalLen}${suffix}`, "utf8");
};

const pad512 = (size: number): Buffer => {
  const rem = size % 512;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0);
};

/**
 * Builds a deterministic POSIX ustar (with PAX extended headers for paths > 100 bytes)
 * gzipped tarball in memory, avoiding any host `tar` binary dependency.
 */
export const createTarGzArchive = (entries: ReadonlyArray<TarEntry>): Buffer => {
  const parts: Array<Buffer> = [];
  for (const entry of entries) {
    const safePath = normalizeRelPath(entry.path);
    const mode = entry.mode ?? 0o644;
    if (Buffer.byteLength(safePath, "utf8") > 100) {
      const paxPayload = createPaxPathRecord(safePath);
      const paxName = `PaxHeaders/${Crypto.createHash("sha256").update(safePath).digest("hex").slice(0, 16)}`;
      parts.push(createTarHeader(paxName, paxPayload.length, 0o644, "x"));
      parts.push(paxPayload);
      parts.push(pad512(paxPayload.length));
    }
    const shortName =
      Buffer.byteLength(safePath, "utf8") <= 100
        ? safePath
        : safePath.slice(-96);
    parts.push(createTarHeader(shortName, entry.content.length, mode, "0"));
    parts.push(entry.content);
    parts.push(pad512(entry.content.length));
  }
  // End-of-archive marker: two 512-byte zero blocks.
  parts.push(Buffer.alloc(1024, 0));
  return Zlib.gzipSync(Buffer.concat(parts), { level: 6 });
};

const listBoundedFiles = (rootDir: string, limit: number): Array<string> | null => {
  const out: Array<string> = [];
  const skip = new Set([
    ".git",
    "node_modules",
    ".next",
    "dist",
    "build",
    ".testfaf",
    "target",
  ]);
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

const readMaybeRelativeFile = (baseDir: string, filePath: string): string => {
  const resolved = Path.isAbsolute(filePath) ? filePath : Path.resolve(baseDir, filePath);
  return Fs.readFileSync(resolved, "utf8");
};

const runExecCredentialPlugin = (
  execCfg: KubeconfigExecConfig,
): { token?: string; cert?: string; key?: string } => {
  if (!execCfg.command) {
    throw new Error("Kubeconfig user.exec is missing `command`.");
  }
  const extraEnv: Record<string, string> = {};
  for (const item of execCfg.env ?? []) {
    if (item.name && item.value !== undefined) extraEnv[item.name] = item.value;
  }
  const res = Bun.spawnSync([execCfg.command, ...(execCfg.args ?? [])], {
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  if (res.exitCode !== 0) {
    const errText = res.stderr.toString("utf8").trim();
    throw new Error(
      `Kubeconfig exec credential command \`${execCfg.command}\` failed (exit ${res.exitCode}): ${errText || "no stderr"}`,
    );
  }
  const parsed = JSON.parse(res.stdout.toString("utf8")) as {
    status?: {
      token?: string;
      clientCertificateData?: string;
      clientKeyData?: string;
    };
  };
  return {
    ...(parsed.status?.token ? { token: parsed.status.token } : {}),
    ...(parsed.status?.clientCertificateData
      ? { cert: parsed.status.clientCertificateData }
      : {}),
    ...(parsed.status?.clientKeyData ? { key: parsed.status.clientKeyData } : {}),
  };
};

const parseKubeconfigFiles = (
  paths: ReadonlyArray<string>,
  cfg: TestfafConfigData,
): KubernetesConnection => {
  const clusters = new Map<string, { entry: KubeconfigClusterEntry; dir: string }>();
  const contexts = new Map<string, { entry: KubeconfigContextEntry; dir: string }>();
  const users = new Map<string, { entry: KubeconfigUserEntry; dir: string }>();
  let currentContext = "";

  for (const p of paths) {
    if (!Fs.existsSync(p)) continue;
    const raw = Fs.readFileSync(p, "utf8");
    const doc = Bun.YAML.parse(raw) as KubeconfigDoc | null;
    if (!doc || typeof doc !== "object") continue;
    const dir = Path.dirname(Path.resolve(p));
    if (!currentContext && doc["current-context"]) {
      currentContext = doc["current-context"];
    }
    for (const c of doc.clusters ?? []) {
      if (c.name && !clusters.has(c.name)) clusters.set(c.name, { entry: c, dir });
    }
    for (const c of doc.contexts ?? []) {
      if (c.name && !contexts.has(c.name)) contexts.set(c.name, { entry: c, dir });
    }
    for (const u of doc.users ?? []) {
      if (u.name && !users.has(u.name)) users.set(u.name, { entry: u, dir });
    }
  }

  const chosenContextName = cfg.kubernetesContext || currentContext;
  if (!chosenContextName) {
    throw new Error(
      `Kubeconfig (${paths.join(", ")}) has no current-context and TESTFAF_K8S_CONTEXT is unset.`,
    );
  }

  const ctxRecord = contexts.get(chosenContextName);
  if (!ctxRecord?.entry.context) {
    throw new Error(`Kubeconfig context "${chosenContextName}" not found.`);
  }
  const ctx = ctxRecord.entry.context;

  const clusterName = ctx.cluster ?? "";
  const clusterRecord = clusters.get(clusterName);
  const cluster = clusterRecord?.entry.cluster;
  if (!clusterRecord || !cluster?.server) {
    throw new Error(
      `Kubeconfig cluster "${clusterName}" for context "${chosenContextName}" has no server URL.`,
    );
  }

  const ca = cfg.kubernetesCaCertPath
    ? Fs.readFileSync(cfg.kubernetesCaCertPath, "utf8")
    : cluster["certificate-authority-data"]
      ? Buffer.from(cluster["certificate-authority-data"], "base64").toString("utf8")
      : cluster["certificate-authority"]
        ? readMaybeRelativeFile(clusterRecord.dir, cluster["certificate-authority"])
        : undefined;

  const userRecord = ctx.user ? users.get(ctx.user) : undefined;
  const user = userRecord?.entry.user;
  let token = cfg.kubernetesToken || undefined;
  let basicAuth: string | undefined;
  let cert: string | undefined;
  let key: string | undefined;

  if (user && userRecord) {
    if (!token) {
      if (user.token) {
        token = user.token;
      } else if (user.tokenFile) {
        token = readMaybeRelativeFile(userRecord.dir, user.tokenFile).trim();
      }
    }
    if (user["client-certificate-data"]) {
      cert = Buffer.from(user["client-certificate-data"], "base64").toString("utf8");
    } else if (user["client-certificate"]) {
      cert = readMaybeRelativeFile(userRecord.dir, user["client-certificate"]);
    }
    if (user["client-key-data"]) {
      key = Buffer.from(user["client-key-data"], "base64").toString("utf8");
    } else if (user["client-key"]) {
      key = readMaybeRelativeFile(userRecord.dir, user["client-key"]);
    }
    if (user.username !== undefined && user.password !== undefined) {
      basicAuth = Buffer.from(`${user.username}:${user.password}`).toString("base64");
    }
    if (!token && !cert && user.exec) {
      const creds = runExecCredentialPlugin(user.exec);
      token = creds.token;
      cert = creds.cert;
      key = creds.key;
    }
  }

  const insecure =
    cfg.kubernetesInsecureSkipTlsVerify || Boolean(cluster["insecure-skip-tls-verify"]);

  return {
    apiServer: cluster.server.replace(/\/+$/, ""),
    namespace: cfg.kubernetesNamespace || ctx.namespace || "default",
    ...(token ? { token } : {}),
    ...(basicAuth ? { basicAuth } : {}),
    ...(ca ? { ca } : {}),
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {}),
    rejectUnauthorized: !insecure,
  };
};

/**
 * Resolves Kubernetes API connection details in standard precedence order:
 * 1. Explicit `TESTFAF_K8S_API_SERVER`
 * 2. Explicit `TESTFAF_K8S_KUBECONFIG`
 * 3. In-cluster ServiceAccount (`KUBERNETES_SERVICE_HOST` + `/var/run/secrets/kubernetes.io/serviceaccount`)
 * 4. Ambient `KUBECONFIG` env var or `~/.kube/config`
 */
export const resolveKubernetesConnection = (
  cfg: TestfafConfigData,
  env: Record<string, string | undefined> = process.env,
  inClusterDir = IN_CLUSTER_SA_DIR,
): KubernetesConnection => {
  if (cfg.kubernetesApiServer) {
    const ca = cfg.kubernetesCaCertPath
      ? Fs.readFileSync(cfg.kubernetesCaCertPath, "utf8")
      : undefined;
    return {
      apiServer: cfg.kubernetesApiServer.replace(/\/+$/, ""),
      namespace: cfg.kubernetesNamespace || "default",
      ...(cfg.kubernetesToken ? { token: cfg.kubernetesToken } : {}),
      ...(ca ? { ca } : {}),
      rejectUnauthorized: !cfg.kubernetesInsecureSkipTlsVerify,
    };
  }

  if (cfg.kubernetesKubeconfig) {
    if (!Fs.existsSync(cfg.kubernetesKubeconfig)) {
      throw new Error(
        `Kubernetes kubeconfig not found at TESTFAF_K8S_KUBECONFIG=${cfg.kubernetesKubeconfig}.`,
      );
    }
    return parseKubeconfigFiles([cfg.kubernetesKubeconfig], cfg);
  }

  const saTokenPath = Path.join(inClusterDir, "token");
  if (
    env.KUBERNETES_SERVICE_HOST &&
    env.KUBERNETES_SERVICE_PORT &&
    Fs.existsSync(saTokenPath)
  ) {
    const host = env.KUBERNETES_SERVICE_HOST;
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const apiServer = `https://${formattedHost}:${env.KUBERNETES_SERVICE_PORT}`;
    const token = cfg.kubernetesToken || Fs.readFileSync(saTokenPath, "utf8").trim();
    const caPath = cfg.kubernetesCaCertPath || Path.join(inClusterDir, "ca.crt");
    const ca = Fs.existsSync(caPath) ? Fs.readFileSync(caPath, "utf8") : undefined;
    const nsPath = Path.join(inClusterDir, "namespace");
    const inClusterNs = Fs.existsSync(nsPath)
      ? Fs.readFileSync(nsPath, "utf8").trim()
      : "default";

    return {
      apiServer,
      namespace: cfg.kubernetesNamespace || inClusterNs || "default",
      ...(token ? { token } : {}),
      ...(ca ? { ca } : {}),
      rejectUnauthorized: !cfg.kubernetesInsecureSkipTlsVerify,
    };
  }

  const envKubeconfigs = (env.KUBECONFIG ?? "")
    .split(Path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  if (envKubeconfigs.length > 0) {
    const existing = envKubeconfigs.filter((p) => Fs.existsSync(p));
    if (existing.length === 0) {
      throw new Error(
        `No readable kubeconfig found in KUBECONFIG=${env.KUBECONFIG}.`,
      );
    }
    return parseKubeconfigFiles(existing, cfg);
  }

  const defaultPath = Path.join(Os.homedir(), ".kube", "config");
  if (Fs.existsSync(defaultPath)) {
    return parseKubeconfigFiles([defaultPath], cfg);
  }

  throw new Error(
    "Kubernetes backend is not configured: run inside a cluster with a ServiceAccount, configure ~/.kube/config (or KUBECONFIG / TESTFAF_K8S_KUBECONFIG), or set TESTFAF_K8S_API_SERVER. See deploy/kubernetes/.",
  );
};

export const buildShardWrapperScript = (
  cmd: ReadonlyArray<string>,
  timeoutMs: number,
  nonce: string,
): string => {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  const quotedCmd = cmd.map(shellQuote).join(" ");
  return [
    "set -u",
    "cat /testfaf-bundle/chunk-* | tar -xzf - -C /workspace || exit 98",
    "cd /workspace || exit 97",
    "out=/tmp/testfaf.out",
    "err=/tmp/testfaf.err",
    "if command -v timeout >/dev/null 2>&1; then",
    "  if timeout 1 true 2>/dev/null; then",
    `    timeout ${secs} ${quotedCmd} >"$out" 2>"$err"`,
    "  else",
    `    timeout -t ${secs} ${quotedCmd} >"$out" 2>"$err"`,
    "  fi",
    "else",
    `  ${quotedCmd} >"$out" 2>"$err"`,
    "fi",
    "rc=$?",
    `printf '\\n__TESTFAF_SHARD_START_${nonce}__\\n'`,
    `printf 'EXIT:%s\\n' "$rc"`,
    `printf 'OUT:'`,
    `head -c ${MAX_CONTAINER_OUTPUT_BYTES} "$out" | base64 | tr -d '\\r\\n'`,
    `printf '\\nERR:'`,
    `head -c ${MAX_CONTAINER_OUTPUT_BYTES} "$err" | base64 | tr -d '\\r\\n'`,
    `printf '\\n__TESTFAF_SHARD_END_${nonce}__\\n'`,
    'exit "$rc"',
  ].join("\n");
};

export const parseShardEnvelope = (
  logs: string,
  nonce: string,
): ParsedShardEnvelope | null => {
  const startMarker = `__TESTFAF_SHARD_START_${nonce}__`;
  const endMarker = `__TESTFAF_SHARD_END_${nonce}__`;
  const startIdx = logs.lastIndexOf(startMarker);
  if (startIdx < 0) return null;
  const endIdx = logs.indexOf(endMarker, startIdx + startMarker.length);
  if (endIdx < 0) return null;

  const body = logs.slice(startIdx + startMarker.length, endIdx);
  const exitMatch = body.match(/(?:^|\n)EXIT:(\d+)\r?(?:\n|$)/);
  const outMatch = body.match(/(?:^|\n)OUT:([A-Za-z0-9+/=]*)\r?(?:\n|$)/);
  const errMatch = body.match(/(?:^|\n)ERR:([A-Za-z0-9+/=]*)\r?(?:\n|$)/);
  if (!exitMatch || !outMatch || !errMatch) return null;

  return {
    exitCode: Number(exitMatch[1]),
    stdout: Buffer.from(outMatch[1]!, "base64").toString("utf8"),
    stderr: Buffer.from(errMatch[1]!, "base64").toString("utf8"),
  };
};

export const buildShardPodSpec = (params: {
  readonly podName: string;
  readonly namespace: string;
  readonly shardId: string;
  readonly shardIndex?: number;
  readonly configMapNames: ReadonlyArray<string>;
  readonly wrapperScript: string;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly cfg: TestfafConfigData;
}) => {
  const {
    podName,
    namespace,
    shardId,
    shardIndex,
    configMapNames,
    wrapperScript,
    env,
    timeoutMs,
    cfg,
  } = params;

  const envEntries: Array<{ name: string; value: string }> = [];
  let hasTmpDir = false;
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    if (k === "TMPDIR") hasTmpDir = true;
    envEntries.push({ name: k, value: v });
  }
  if (!hasTmpDir) envEntries.push({ name: "TMPDIR", value: "/tmp" });

  const requests: Record<string, string> = {};
  const limits: Record<string, string> = {};
  if (cfg.kubernetesCpuRequest) requests.cpu = cfg.kubernetesCpuRequest;
  if (cfg.kubernetesMemoryRequest) requests.memory = cfg.kubernetesMemoryRequest;
  if (cfg.kubernetesCpuLimit) limits.cpu = cfg.kubernetesCpuLimit;
  if (cfg.kubernetesMemoryLimit) limits.memory = cfg.kubernetesMemoryLimit;

  const resources: Record<string, Record<string, string>> = {};
  if (Object.keys(requests).length > 0) resources.requests = requests;
  if (Object.keys(limits).length > 0) resources.limits = limits;

  const labels: Record<string, string> = {
    "app.kubernetes.io/name": "testfaf",
    "app.kubernetes.io/component": "shard",
    "app.kubernetes.io/managed-by": "testfaf",
    "testfaf.io/shard-id": shardId,
  };
  if (shardIndex !== undefined) {
    labels["testfaf.io/shard-index"] = String(shardIndex);
  }

  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName,
      namespace,
      labels,
    },
    spec: {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      activeDeadlineSeconds: Math.max(30, Math.ceil(timeoutMs / 1000) + 60),
      terminationGracePeriodSeconds: 5,
      ...(cfg.kubernetesServiceAccount
        ? { serviceAccountName: cfg.kubernetesServiceAccount }
        : {}),
      ...(cfg.kubernetesRuntimeClassName
        ? { runtimeClassName: cfg.kubernetesRuntimeClassName }
        : {}),
      ...(cfg.kubernetesImagePullSecret
        ? { imagePullSecrets: [{ name: cfg.kubernetesImagePullSecret }] }
        : {}),
      securityContext: {
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "shard",
          image: cfg.kubernetesImage,
          imagePullPolicy: cfg.kubernetesImagePullPolicy,
          command: ["/bin/sh", "-c", wrapperScript],
          workingDir: "/workspace",
          env: envEntries,
          ...(Object.keys(resources).length > 0 ? { resources } : {}),
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: [
            { name: "bundle", mountPath: "/testfaf-bundle", readOnly: true },
            { name: "workspace", mountPath: "/workspace" },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
      ],
      volumes: [
        {
          name: "bundle",
          projected: {
            sources: configMapNames.map((name) => ({ configMap: { name } })),
          },
        },
        { name: "workspace", emptyDir: {} },
        { name: "tmp", emptyDir: {} },
      ],
    },
  };
};

const k8sRequest = async (
  conn: KubernetesConnection,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; text: string }> => {
  const headers: Record<string, string> = {
    accept: "application/json, text/plain",
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (conn.token) {
    headers.authorization = `Bearer ${conn.token}`;
  } else if (conn.basicAuth) {
    headers.authorization = `Basic ${conn.basicAuth}`;
  }

  const tls: Bun.TLSOptions | undefined = conn.apiServer.startsWith("https://")
    ? {
        ...(conn.ca ? { ca: conn.ca } : {}),
        ...(conn.cert ? { cert: conn.cert } : {}),
        ...(conn.key ? { key: conn.key } : {}),
        rejectUnauthorized: conn.rejectUnauthorized,
      }
    : undefined;

  const init: RequestInit & { tls?: Bun.TLSOptions } = {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: signal ?? AbortSignal.timeout(30_000),
    ...(tls ? { tls } : {}),
  };

  const res = await fetch(`${conn.apiServer}${path}`, init);
  return { status: res.status, text: await res.text() };
};

const assertK8sOk = (
  op: string,
  res: { status: number; text: string },
): void => {
  if (res.status >= 200 && res.status < 300) return;
  let detail = res.text.slice(0, 500);
  try {
    const parsed = JSON.parse(res.text) as { message?: string; reason?: string };
    if (parsed.message) {
      detail = parsed.reason ? `${parsed.reason}: ${parsed.message}` : parsed.message;
    }
  } catch {
    // Keep raw text snippet
  }
  throw new Error(`Kubernetes API ${op} failed (HTTP ${res.status}): ${detail}`);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const collectArchiveChunks = (
  req: SandboxExecRequest,
): ReadonlyArray<{ readonly key: string; readonly base64: string }> => {
  const relFiles =
    req.shardFiles && req.shardFiles.length > 0
      ? (listBoundedFiles(req.rootDir, MAX_INLINE_FILES) ??
        collectShardClosure(req.rootDir, req.shardFiles))
      : walkFiles(req.rootDir);

  const entries: Array<TarEntry> = [];
  for (const rel of relFiles) {
    const abs = Path.join(req.rootDir, rel);
    try {
      const stat = Fs.statSync(abs);
      if (!stat.isFile()) continue;
      const content = Fs.readFileSync(abs);
      const isExecutable = (stat.mode & 0o111) !== 0;
      entries.push({ path: rel, content, mode: isExecutable ? 0o755 : 0o644 });
    } catch {
      // Skip unreadable entries
    }
  }

  const archive = createTarGzArchive(entries);
  if (archive.length > MAX_TOTAL_ARCHIVE_BYTES) {
    throw new Error(
      `Kubernetes shard archive exceeded ${MAX_TOTAL_ARCHIVE_BYTES} bytes (${archive.length} bytes compressed across ${entries.length} files).`,
    );
  }

  const chunks: Array<{ key: string; base64: string }> = [];
  if (archive.length === 0) {
    chunks.push({ key: "chunk-000", base64: "" });
    return chunks;
  }

  for (let offset = 0, idx = 0; offset < archive.length; offset += MAX_CONFIGMAP_RAW_BYTES, idx++) {
    const slice = archive.subarray(
      offset,
      Math.min(offset + MAX_CONFIGMAP_RAW_BYTES, archive.length),
    );
    chunks.push({
      key: `chunk-${String(idx).padStart(3, "0")}`,
      base64: slice.toString("base64"),
    });
  }
  return chunks;
};

/**
 * Executes a test shard in an ephemeral Kubernetes Pod:
 * 1. Packs the shard's files into a gzipped tarball across immutable ConfigMap chunk(s).
 * 2. Creates a locked-down Pod (`restartPolicy: Never`, `automountServiceAccountToken: false`).
 * 3. Polls Pod status until completion (failing fast on image pull / container config errors).
 * 4. Reads container logs, extracts separate stdout/stderr/exitCode from the nonce-framed envelope.
 * 5. Always deletes the Pod and ConfigMap(s) in `finally`.
 */
export const executeInKubernetesPod = async (
  cfg: TestfafConfigData,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  if (req.cmd.length === 0) {
    throw new Error("Kubernetes shard command cannot be empty.");
  }

  const conn = resolveKubernetesConnection(cfg);
  const ns = encodeURIComponent(conn.namespace);
  const shardId = Crypto.randomBytes(6).toString("hex");
  const nonce = Crypto.randomBytes(16).toString("hex");
  const podName = `testfaf-shard-${shardId}`;
  const chunks = collectArchiveChunks(req);

  const createdConfigMaps: Array<string> = [];
  let podCreated = false;

  const cleanup = async (): Promise<void> => {
    const tasks: Array<Promise<unknown>> = [];
    if (podCreated) {
      tasks.push(
        k8sRequest(
          conn,
          "DELETE",
          `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}?gracePeriodSeconds=0&propagationPolicy=Background`,
        ).catch(() => undefined),
      );
    }
    for (const cmName of createdConfigMaps) {
      tasks.push(
        k8sRequest(
          conn,
          "DELETE",
          `/api/v1/namespaces/${ns}/configmaps/${encodeURIComponent(cmName)}?propagationPolicy=Background`,
        ).catch(() => undefined),
      );
    }
    await Promise.allSettled(tasks);
  };

  const startedAt = performance.now();
  let readyAt: number | undefined;

  try {
    // 1. Create immutable ConfigMap(s) carrying the compressed shard archive.
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const cmName = `testfaf-shard-${shardId}-${i}`;
      const cmBody = {
        apiVersion: "v1",
        kind: "ConfigMap",
        immutable: true,
        metadata: {
          name: cmName,
          namespace: conn.namespace,
          labels: {
            "app.kubernetes.io/name": "testfaf",
            "app.kubernetes.io/component": "shard",
            "app.kubernetes.io/managed-by": "testfaf",
            "testfaf.io/shard-id": shardId,
          },
        },
        binaryData: {
          [chunk.key]: chunk.base64,
        },
      };
      const cmRes = await k8sRequest(
        conn,
        "POST",
        `/api/v1/namespaces/${ns}/configmaps`,
        cmBody,
      );
      assertK8sOk(`create ConfigMap ${cmName}`, cmRes);
      createdConfigMaps.push(cmName);
    }

    // 2. Create the ephemeral shard Pod.
    const wrapperScript = buildShardWrapperScript(req.cmd, req.timeoutMs, nonce);
    const podBody = buildShardPodSpec({
      podName,
      namespace: conn.namespace,
      shardId,
      ...(req.shardIndex !== undefined ? { shardIndex: req.shardIndex } : {}),
      configMapNames: createdConfigMaps,
      wrapperScript,
      env: req.env,
      timeoutMs: req.timeoutMs,
      cfg,
    });
    const podRes = await k8sRequest(
      conn,
      "POST",
      `/api/v1/namespaces/${ns}/pods`,
      podBody,
    );
    assertK8sOk(`create Pod ${podName}`, podRes);
    podCreated = true;

    // 3. Poll Pod status until Succeeded / Failed, fatal waiting error, or timeout.
    const pollIntervalMs = Math.max(25, cfg.kubernetesPollIntervalMs);
    const startupGraceMs = Math.min(60_000, Math.max(5_000, req.timeoutMs));
    const runGraceMs = Math.min(15_000, Math.max(2_000, req.timeoutMs));
    let finalPod: K8sPodObject | null = null;
    let lastSchedulingMessage = "";
    let timedOut = false;

    while (true) {
      const statusRes = await k8sRequest(
        conn,
        "GET",
        `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}`,
      );
      assertK8sOk(`get Pod ${podName}`, statusRes);
      const pod = JSON.parse(statusRes.text) as K8sPodObject;
      const phase = pod.status?.phase;
      const containerStatus =
        pod.status?.containerStatuses?.find((c) => c.name === "shard") ??
        pod.status?.containerStatuses?.[0];

      if (
        readyAt === undefined &&
        (phase === "Running" ||
          containerStatus?.state?.running !== undefined ||
          containerStatus?.state?.terminated !== undefined)
      ) {
        readyAt = performance.now();
      }

      const waiting = containerStatus?.state?.waiting;
      if (waiting?.reason && FATAL_WAITING_REASONS.has(waiting.reason)) {
        throw new Error(
          `Kubernetes shard Pod ${podName} failed to start (${waiting.reason}): ${waiting.message ?? "no details"}`,
        );
      }

      const scheduledCond = pod.status?.conditions?.find(
        (c) => c.type === "PodScheduled" && c.status === "False",
      );
      if (scheduledCond?.message) {
        lastSchedulingMessage = `${scheduledCond.reason ?? "Unschedulable"}: ${scheduledCond.message}`;
      }

      if (phase === "Succeeded" || phase === "Failed") {
        finalPod = pod;
        if (pod.status?.reason === "DeadlineExceeded") {
          timedOut = true;
        }
        break;
      }

      const now = performance.now();
      if (readyAt !== undefined) {
        if (now - readyAt > req.timeoutMs + runGraceMs) {
          timedOut = true;
          finalPod = pod;
          break;
        }
      } else if (now - startedAt > req.timeoutMs + startupGraceMs) {
        timedOut = true;
        finalPod = pod;
        break;
      }

      await sleep(pollIntervalMs);
    }

    // 4. Fetch container logs (best-effort if the pod timed out before starting).
    let rawLogs = "";
    const logRes = await k8sRequest(
      conn,
      "GET",
      `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}/log?container=shard`,
    );
    if (logRes.status >= 200 && logRes.status < 300) {
      rawLogs = logRes.text;
    }

    const durationMs = Math.round(performance.now() - startedAt);
    const parsed = parseShardEnvelope(rawLogs, nonce);

    if (parsed) {
      const didTimeout = timedOut || parsed.exitCode === 124;
      const stderr = didTimeout
        ? `${parsed.stderr}\n[testfaf] shard timed out after ${req.timeoutMs}ms`.trimStart()
        : parsed.stderr;
      return {
        exitCode: didTimeout ? 124 : parsed.exitCode,
        stdout: truncateText(parsed.stdout),
        stderr: truncateText(stderr),
        durationMs,
        timedOut: didTimeout,
        ...(readyAt !== undefined ? { readyAt } : {}),
      };
    }

    // Fallback when container exited before printing the framed envelope (e.g. OOMKilled or timeout).
    const terminated = (
      finalPod?.status?.containerStatuses?.find((c) => c.name === "shard") ??
      finalPod?.status?.containerStatuses?.[0]
    )?.state?.terminated;

    if (timedOut) {
      const reasonDetail =
        readyAt === undefined && lastSchedulingMessage
          ? ` (pod never started: ${lastSchedulingMessage})`
          : "";
      return {
        exitCode: 124,
        stdout: truncateText(rawLogs),
        stderr: `[testfaf] kubernetes shard timed out after ${req.timeoutMs}ms${reasonDetail}`,
        durationMs,
        timedOut: true,
        ...(readyAt !== undefined ? { readyAt } : {}),
      };
    }

    const exitCode =
      terminated?.exitCode ?? (finalPod?.status?.phase === "Succeeded" ? 0 : 1);
    const termNote = terminated?.reason
      ? `[testfaf] pod terminated (${terminated.reason}${terminated.message ? `: ${terminated.message}` : ""})`
      : finalPod?.status?.message
        ? `[testfaf] pod ended: ${finalPod.status.message}`
        : "";

    return {
      exitCode,
      stdout: truncateText(rawLogs),
      stderr: truncateText(termNote),
      durationMs,
      timedOut: false,
      ...(readyAt !== undefined ? { readyAt } : {}),
    };
  } finally {
    await cleanup();
  }
};
