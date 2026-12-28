import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Zlib from "node:zlib";
import { IN_CLUSTER_SA_DIR, type TestfafConfigData } from "../config.ts";
import { STORYBOOK_REPORTER } from "../services/storybook.ts";
import type { SandboxExecRequest, SandboxExecResult } from "./backend.ts";

/** Keep each ConfigMap well under etcd's 1 MiB object limit after base64 + JSON overhead. */
export const MAX_CONFIGMAP_RAW_BYTES = 640 * 1024;
/** Pre-compression raw input budget enforced incrementally before reading files into memory. */
export const MAX_UNCOMPRESSED_ARCHIVE_BYTES = 16 * 1024 * 1024;
/** Compressed archive cap per shard to protect cluster etcd storage. */
export const MAX_TOTAL_ARCHIVE_BYTES = 4 * 1024 * 1024;
const MAX_CONTAINER_OUTPUT_BYTES = 1024 * 1024;
const CONTAINER_HEAD_TAIL_BYTES = 512 * 1024;
const MAX_RETURNED_OUTPUT_CHARS = 256 * 1024;

/**
 * VCS, dependency, and build-cache directories excluded from shard archives.
 * Intentionally keeps runtime directories like `fixtures/`, `__fixtures__/`, `bin/`, and `examples/`.
 */
const ARCHIVE_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  "coverage",
  ".venv",
  "venv",
  ".pixi",
  "__pycache__",
  "target",
  ".gradle",
  ".build",
  ".lake",
  ".blood",
  "obj",
  "vendor",
  ".testfaf",
]);

/** Terminal container waiting states where kubelet will not recover without intervention. */
const FATAL_WAITING_REASONS = new Set([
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
  /** When set, emits a POSIX symlink (`typeflag: '2'`) pointing to this relative target. */
  readonly linkname?: string;
  /** When true, emits a POSIX directory entry (`typeflag: '5'`). */
  readonly isDirectory?: boolean;
}

export interface ParsedShardEnvelope {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

interface KubeconfigClusterEntry {
  readonly name?: string;
  readonly cluster?: {
    readonly server?: string;
    readonly "certificate-authority-data"?: string;
    readonly "certificate-authority"?: string;
    readonly "insecure-skip-tls-verify"?: unknown;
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
  readonly apiVersion?: string;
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
  readonly metadata?: {
    readonly name?: string;
    readonly namespace?: string;
    readonly deletionTimestamp?: string;
  };
  readonly status?: K8sPodStatus;
}

interface CachedExecCreds {
  readonly token?: string;
  readonly cert?: string;
  readonly key?: string;
  readonly expiresAtMs: number;
}

const execCredCache = new Map<string, CachedExecCreds>();

/**
 * Escapes every `$` as `$$` for Kubernetes container `command`, `args`, and `env[].value`.
 * Kubernetes `expansion.Expand` collapses every `$$` back to a literal `$` and never
 * treats the escaped sequence as a `$(VAR)` reference, preserving `$foo`, `$$`, and `$(VAR)`.
 */
export const escapeK8sCommandArg = (value: string): string =>
  value.replace(/\$/g, () => "$$");

const truncateHeadTail = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const marker = `\n... [truncated ${text.length - maxChars} chars] ...\n`;
  if (maxChars <= marker.length + 16) return text.slice(-maxChars);
  const half = Math.floor((maxChars - marker.length) / 2);
  return `${text.slice(0, half)}${marker}${text.slice(-(maxChars - marker.length - half))}`;
};

/**
 * Truncates long output while preserving both an intact trailing JUnit XML report
 * (`<?xml...<testsuites>`) and head+tail of the preceding output. If a container-side
 * truncation marker (`truncationMarker`) fell *inside* the trailing JUnit XML block,
 * invalidates the damaged XML so `extractJunit` reports per-test results as unavailable
 * rather than falsely empty (`failedTests: []`).
 */
export const truncateOutputPreservingJunit = (
  text: string,
  truncationMarker?: string,
): string => {
  let working = text;
  const xmlStart = working.lastIndexOf("<?xml");
  if (xmlStart >= 0) {
    const tail = working.slice(xmlStart).trimEnd();
    const isJunit =
      /^<\?xml[^>]*\?>\s*<testsuites\b/.test(tail) && tail.endsWith("</testsuites>");
    if (
      isJunit &&
      truncationMarker &&
      tail.includes(truncationMarker)
    ) {
      // Truncation occurred inside the JUnit report itself: append a trailing note so
      // `extractJunit` rejects the damaged XML instead of dropping missing failures.
      working = `${working.trimEnd()}\n[testfaf] junit report truncated; per-test results unavailable`;
    } else if (isJunit && working.length > MAX_RETURNED_OUTPUT_CHARS) {
      // Always retain a bounded runner summary prefix even when intact JUnit XML alone > 256 KiB.
      const budget = Math.max(16 * 1024, MAX_RETURNED_OUTPUT_CHARS - tail.length - 2);
      const prefix = truncateHeadTail(working.slice(0, xmlStart), budget);
      return `${prefix}\n${tail}`;
    }
  }
  return truncateHeadTail(working, MAX_RETURNED_OUTPUT_CHARS);
};

const normalizeRelPath = (rel: string): string => {
  const cleaned = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !cleaned ||
    cleaned === "." ||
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

const splitUstarPath = (
  safePath: string,
): { readonly prefix: string; readonly name: string } | null => {
  const totalBytes = Buffer.byteLength(safePath, "utf8");
  if (totalBytes <= 100) return { prefix: "", name: safePath };
  if (totalBytes > 255) return null;
  let splitIdx = safePath.lastIndexOf("/");
  while (splitIdx > 0) {
    const prefix = safePath.slice(0, splitIdx);
    const name = safePath.slice(splitIdx + 1);
    if (
      name.length > 0 &&
      Buffer.byteLength(prefix, "utf8") <= 155 &&
      Buffer.byteLength(name, "utf8") <= 100
    ) {
      return { prefix, name };
    }
    splitIdx = safePath.lastIndexOf("/", splitIdx - 1);
  }
  return null;
};

const createTarHeader = (
  name: string,
  prefix: string,
  size: number,
  mode: number,
  typeflag: "0" | "2" | "5" | "x",
  linkname = "",
): Buffer => {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    const linkBuf = Buffer.from(linkname, "utf8");
    linkBuf.copy(header, 157, 0, Math.min(linkBuf.length, 100));
  }
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    const prefixBuf = Buffer.from(prefix, "utf8");
    prefixBuf.copy(header, 345, 0, Math.min(prefixBuf.length, 155));
  }

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
};

const createPaxRecord = (key: string, value: string): Buffer => {
  const suffix = ` ${key}=${value}\n`;
  let totalLen = Buffer.byteLength(suffix, "utf8") + 1;
  while (Buffer.byteLength(`${totalLen}${suffix}`, "utf8") !== totalLen) {
    totalLen = Buffer.byteLength(`${totalLen}${suffix}`, "utf8");
  }
  return Buffer.from(`${totalLen}${suffix}`, "utf8");
};

const roundUp512 = (size: number): number => Math.ceil(size / 512) * 512;

const pad512 = (size: number): Buffer => {
  const rem = size % 512;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0);
};

const estimateTarEntryBytes = (
  safePath: string,
  contentBytes: number,
  linkname?: string,
): number => {
  let bytes = 512 + roundUp512(contentBytes);
  const needsPaxPath = splitUstarPath(safePath) === null;
  const needsPaxLink = linkname !== undefined && Buffer.byteLength(linkname, "utf8") > 100;
  if (needsPaxPath || needsPaxLink) {
    let paxLen = 0;
    if (needsPaxPath) paxLen += createPaxRecord("path", safePath).length;
    if (needsPaxLink && linkname !== undefined) paxLen += createPaxRecord("linkpath", linkname).length;
    bytes += 512 + roundUp512(paxLen);
  }
  return bytes;
};

/**
 * Builds a deterministic POSIX ustar (using standard ustar `prefix` up to 255 bytes,
 * PAX extended headers for longer paths/symlink targets, and `typeflag: '2'` for symlinks)
 * gzipped tarball.
 */
export const createTarGzArchive = (entries: ReadonlyArray<TarEntry>): Buffer => {
  const parts: Array<Buffer> = [];
  for (const entry of entries) {
    const safePath = normalizeRelPath(entry.path);
    const isSymlink = entry.linkname !== undefined;
    const isDir = Boolean(entry.isDirectory) && !isSymlink;
    const tarPath = isDir ? `${safePath.replace(/\/+$/, "")}/` : safePath;
    const typeflag: "0" | "2" | "5" = isSymlink ? "2" : isDir ? "5" : "0";
    const mode = entry.mode ?? (isSymlink ? 0o777 : isDir ? 0o755 : 0o644);
    const ustar = splitUstarPath(tarPath);
    const needsPaxLink = isSymlink && Buffer.byteLength(entry.linkname!, "utf8") > 100;

    if (ustar && !needsPaxLink) {
      parts.push(
        createTarHeader(
          ustar.name,
          ustar.prefix,
          isSymlink || isDir ? 0 : entry.content.length,
          mode,
          typeflag,
          entry.linkname ?? "",
        ),
      );
    } else {
      const hash = Crypto.createHash("sha256").update(tarPath).digest("hex").slice(0, 16);
      const paxRecords: Array<Buffer> = [];
      if (!ustar) paxRecords.push(createPaxRecord("path", tarPath));
      if (needsPaxLink) paxRecords.push(createPaxRecord("linkpath", entry.linkname!));
      const paxPayload = Buffer.concat(paxRecords);
      parts.push(createTarHeader(`PaxHeaders/${hash}`, "", paxPayload.length, 0o644, "x"));
      parts.push(paxPayload);
      parts.push(pad512(paxPayload.length));
      parts.push(
        createTarHeader(
          ustar ? ustar.name : `pax/${hash}`,
          ustar ? ustar.prefix : "",
          isSymlink || isDir ? 0 : entry.content.length,
          mode,
          typeflag,
          needsPaxLink ? `pax-link/${hash}` : (entry.linkname ?? ""),
        ),
      );
    }
    if (!isSymlink && !isDir) {
      parts.push(entry.content);
      parts.push(pad512(entry.content.length));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Zlib.gzipSync(Buffer.concat(parts), { level: 6 });
};

const readMaybeRelativeFile = (baseDir: string, filePath: string): string => {
  const resolved = Path.isAbsolute(filePath) ? filePath : Path.resolve(baseDir, filePath);
  return Fs.readFileSync(resolved, "utf8");
};

const runExecCredentialPlugin = async (
  execCfg: KubeconfigExecConfig,
): Promise<{ token?: string; cert?: string; key?: string }> => {
  if (!execCfg.command) {
    throw new Error("Kubeconfig user.exec is missing `command`.");
  }
  const cacheKey = JSON.stringify([
    execCfg.command,
    execCfg.args ?? [],
    execCfg.env ?? [],
  ]);
  const cached = execCredCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return {
      ...(cached.token ? { token: cached.token } : {}),
      ...(cached.cert ? { cert: cached.cert } : {}),
      ...(cached.key ? { key: cached.key } : {}),
    };
  }

  const extraEnv: Record<string, string> = {
    KUBERNETES_EXEC_INFO: JSON.stringify({
      kind: "ExecCredential",
      apiVersion: execCfg.apiVersion ?? "client.authentication.k8s.io/v1",
      spec: { interactive: false },
    }),
  };
  for (const item of execCfg.env ?? []) {
    if (item.name && item.value !== undefined) extraEnv[item.name] = item.value;
  }

  const proc = Bun.spawn([execCfg.command, ...(execCfg.args ?? [])], {
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, 15_000);

  let stdoutText = "";
  let exitCode = 1;
  try {
    [stdoutText, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } finally {
    clearTimeout(timer);
  }

  if (timedOut) {
    throw new Error(`Kubeconfig exec credential command \`${execCfg.command}\` timed out after 15s.`);
  }
  if (exitCode !== 0) {
    // Intentionally omit plugin stderr so secrets/tokens never leak to API/MCP callers.
    throw new Error(
      `Kubeconfig exec credential command \`${execCfg.command}\` failed (exit ${exitCode}).`,
    );
  }

  let parsed: {
    status?: {
      token?: string;
      clientCertificateData?: string;
      clientKeyData?: string;
      expirationTimestamp?: string;
    };
  };
  try {
    parsed = JSON.parse(stdoutText) as typeof parsed;
  } catch {
    throw new Error(
      `Kubeconfig exec credential command \`${execCfg.command}\` returned invalid JSON.`,
    );
  }

  const creds = {
    ...(parsed.status?.token ? { token: parsed.status.token } : {}),
    ...(parsed.status?.clientCertificateData
      ? { cert: parsed.status.clientCertificateData }
      : {}),
    ...(parsed.status?.clientKeyData ? { key: parsed.status.clientKeyData } : {}),
  };

  const parsedExp = parsed.status?.expirationTimestamp
    ? Date.parse(parsed.status.expirationTimestamp)
    : Number.NaN;
  const expiresAtMs = Number.isFinite(parsedExp)
    ? parsedExp - 60_000
    : Date.now() + 60_000;
  if (expiresAtMs > Date.now()) {
    execCredCache.set(cacheKey, { ...creds, expiresAtMs });
  }
  return creds;
};

const parseKubeconfigFiles = async (
  paths: ReadonlyArray<string>,
  cfg: TestfafConfigData,
): Promise<KubernetesConnection> => {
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
      const creds = await runExecCredentialPlugin(user.exec);
      token = creds.token;
      cert = creds.cert;
      key = creds.key;
    }
  }

  // Strict boolean check so quoted YAML `"false"` never disables TLS verification.
  const insecure =
    cfg.kubernetesInsecureSkipTlsVerify ||
    cluster["insecure-skip-tls-verify"] === true;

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
export const resolveKubernetesConnection = async (
  cfg: TestfafConfigData,
  env: Record<string, string | undefined> = process.env,
  inClusterDir = IN_CLUSTER_SA_DIR,
): Promise<KubernetesConnection> => {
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
    const ca = cfg.kubernetesCaCertPath
      ? Fs.readFileSync(cfg.kubernetesCaCertPath, "utf8")
      : Fs.existsSync(Path.join(inClusterDir, "ca.crt"))
        ? Fs.readFileSync(Path.join(inClusterDir, "ca.crt"), "utf8")
        : undefined;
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

let cachedInlineStorybookReporter: string | null = null;
const inlineStorybookReporter = (): string => {
  if (cachedInlineStorybookReporter === null) {
    const src = Fs.readFileSync(STORYBOOK_REPORTER, "utf8");
    cachedInlineStorybookReporter = `data:text/javascript,${encodeURIComponent(src)}`;
  }
  return cachedInlineStorybookReporter;
};

/**
 * Rewrites server-side absolute paths under `rootDir` (such as `localBin` resolving
 * `<rootDir>/node_modules/.bin/vitest`), strips host-only `--archive-file <rootDir>/target/...`,
 * and inlines server-local Storybook Vitest reporter paths so commands work on external clusters.
 */
export const rewriteShardCommandForPod = (
  cmd: ReadonlyArray<string>,
  rootDir: string,
): Array<string> => {
  const normRoot = Path.resolve(rootDir);
  const rootPrefix = normRoot.endsWith(Path.sep) ? normRoot : `${normRoot}${Path.sep}`;
  const binPrefixes = [
    `${rootPrefix}node_modules${Path.sep}.bin${Path.sep}`,
    `${rootPrefix}vendor${Path.sep}bin${Path.sep}`,
  ];
  const targetPrefix = `${rootPrefix}target${Path.sep}`;
  const storybookFlag = `--reporter=${STORYBOOK_REPORTER}`;
  const quoteSh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const mojoHostBins = [
    Path.join(normRoot, ".pixi/envs/default/bin/mojo"),
    Path.join(normRoot, ".venv/bin/mojo"),
    Path.join(normRoot, "venv/bin/mojo"),
  ];
  const mojoPixiEnv = Path.join(normRoot, ".pixi/envs/default");

  const out: Array<string> = [];
  for (let i = 0; i < cmd.length; i++) {
    let arg = cmd[i]!;
    // Prebuilt host nextest archives live under excluded `target/`; drop the flag so nextest builds/runs in-Pod.
    if (arg === "--archive-file" && cmd[i + 1]?.startsWith(targetPrefix)) {
      i++;
      continue;
    }
    if (arg === storybookFlag) {
      out.push(`--reporter=${inlineStorybookReporter()}`);
      continue;
    }
    // Rewrite host-local Mojo `.pixi`/`.venv` binary references inside `sh -c` scripts to `mojo` on PATH.
    if (i === 2 && cmd[0] === "sh" && cmd[1] === "-c") {
      const activatePrefix = `export CONDA_PREFIX=${quoteSh(mojoPixiEnv)}; export MODULAR_HOME="$CONDA_PREFIX/share/max" PATH="$CONDA_PREFIX/bin:$PATH"\n`;
      if (arg.startsWith(activatePrefix)) arg = arg.slice(activatePrefix.length);
      for (const hostBin of mojoHostBins) {
        arg = arg.replaceAll(quoteSh(hostBin), "'mojo'");
      }
      out.push(arg);
      continue;
    }
    const matchedPrefix = binPrefixes.find((p) => arg.startsWith(p));
    if (matchedPrefix) {
      const binName = arg.slice(matchedPrefix.length);
      if (binName && !binName.includes(Path.sep)) {
        out.push(binName);
        continue;
      }
    }
    if (arg.startsWith(rootPrefix)) {
      out.push(`/workspace/${arg.slice(rootPrefix.length).replace(/\\/g, "/")}`);
      continue;
    }
    out.push(arg);
  }
  return out;
};

/**
 * Generates the POSIX shell wrapper run as `/bin/sh -c <wrapper> testfaf-shard <cmd...>`.
 * Passing the test command via positional parameters (`"$@"`) avoids repeating large file lists
 * inside one `-c` argument (preventing Linux `MAX_ARG_STRLEN` / `E2BIG` failures).
 */
export const buildShardWrapperScript = (
  timeoutMs: number,
  nonce: string,
): string => {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  const metaDir = `/tmp/.testfaf-${nonce}`;
  return [
    "set -u",
    `mkdir -p "${metaDir}" /tmp/work || exit 97`,
    'export TMPDIR="/tmp/work"',
    '[ -w "${HOME:-/}" ] || export HOME="/tmp/work"',
    "cat /testfaf-bundle/chunk-* | tar -xzf - -C /workspace || exit 98",
    "cd /workspace || exit 97",
    `out="${metaDir}/stdout"`,
    `err="${metaDir}/stderr"`,
    "timed_out=0",
    "start_s=$(date +%s 2>/dev/null || echo 0)",
    "if command -v timeout >/dev/null 2>&1; then",
    "  if timeout -k 1 1 true 2>/dev/null; then",
    `    timeout -k 5 ${secs} "$@" >"$out" 2>"$err"`,
    "    rc=$?",
    "  elif timeout 1 true 2>/dev/null; then",
    `    timeout ${secs} "$@" >"$out" 2>"$err"`,
    "    rc=$?",
    "  else",
    `    timeout -t ${secs} "$@" >"$out" 2>"$err"`,
    "    rc=$?",
    "  fi",
    "else",
    '  "$@" >"$out" 2>"$err"',
    "  rc=$?",
    "fi",
    "end_s=$(date +%s 2>/dev/null || echo 0)",
    "elapsed=$((end_s - start_s))",
    'if [ "$rc" -eq 124 ]; then',
    "  timed_out=1",
    `elif { [ "$rc" -eq 143 ] || [ "$rc" -eq 137 ]; } && [ "$elapsed" -ge ${secs} ]; then`,
    "  timed_out=1",
    "  rc=124",
    "fi",
    // Keep 512 KiB head + 512 KiB tail on large outputs, marking the splice point with the
    // shard nonce so damaged mid-XML JUnit reports are never misinterpreted as complete.
    "emit_stream() {",
    '  file="$1"',
    '  size=$(wc -c < "$file" 2>/dev/null | tr -d " ")',
    `  if [ -n "$size" ] && [ "$size" -gt ${MAX_CONTAINER_OUTPUT_BYTES} ]; then`,
    `    { head -c ${CONTAINER_HEAD_TAIL_BYTES} "$file"; printf '\\n__TESTFAF_TRUNCATED_${nonce}__\\n'; tail -c ${CONTAINER_HEAD_TAIL_BYTES} "$file"; } | base64`,
    "  else",
    '    base64 < "$file"',
    "  fi",
    "}",
    `printf '\\n__TESTFAF_SHARD_START_${nonce}__\\n'`,
    `printf 'EXIT:%s\\n' "$rc"`,
    `printf 'TIMED_OUT:%s\\n' "$timed_out"`,
    `printf 'OUT_BEGIN\\n'`,
    'emit_stream "$out"',
    `printf '\\nOUT_END\\n'`,
    `printf 'ERR_BEGIN\\n'`,
    'emit_stream "$err"',
    `printf '\\nERR_END\\n'`,
    `printf '__TESTFAF_SHARD_END_${nonce}__\\n'`,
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
  if (!exitMatch) return null;
  const timedOutMatch = body.match(/(?:^|\n)TIMED_OUT:([01])\r?(?:\n|$)/);

  const outMatch = body.match(/(?:^|\n)OUT_BEGIN\r?\n([\s\S]*?)\r?\nOUT_END(?:\r?\n|$)/);
  const errMatch = body.match(/(?:^|\n)ERR_BEGIN\r?\n([\s\S]*?)\r?\nERR_END(?:\r?\n|$)/);
  if (!outMatch || !errMatch) return null;

  const outB64 = outMatch[1]!.replace(/\s+/g, "");
  const errB64 = errMatch[1]!.replace(/\s+/g, "");

  return {
    exitCode: Number(exitMatch[1]),
    timedOut: timedOutMatch?.[1] === "1" || Number(exitMatch[1]) === 124,
    stdout: Buffer.from(outB64, "base64").toString("utf8"),
    stderr: Buffer.from(errB64, "base64").toString("utf8"),
  };
};

const graceWindowsFor = (timeoutMs: number) => ({
  startupGraceMs: Math.min(60_000, Math.max(5_000, timeoutMs)),
  // Always exceed the wrapper's `timeout -k 5` SIGKILL grace so short timeouts still emit logs.
  runGraceMs: Math.min(20_000, Math.max(7_000, timeoutMs)),
});

export const buildShardPodSpec = (params: {
  readonly podName: string;
  readonly namespace: string;
  readonly shardId: string;
  readonly shardIndex?: number;
  readonly configMapNames: ReadonlyArray<string>;
  readonly wrapperScript: string;
  readonly cmd: ReadonlyArray<string>;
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
    cmd,
    env,
    timeoutMs,
    cfg,
  } = params;

  const envEntries: Array<{ name: string; value: string }> = [];
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    if (k === "TMPDIR") continue; // Wrapper isolates TMPDIR=/tmp/work from capture files.
    envEntries.push({ name: k, value: escapeK8sCommandArg(v) });
  }

  const requests: Record<string, string> = {};
  const limits: Record<string, string> = {};
  if (cfg.kubernetesCpuRequest) requests.cpu = cfg.kubernetesCpuRequest;
  if (cfg.kubernetesMemoryRequest) requests.memory = cfg.kubernetesMemoryRequest;
  if (cfg.kubernetesCpuLimit) limits.cpu = cfg.kubernetesCpuLimit;
  if (cfg.kubernetesMemoryLimit) limits.memory = cfg.kubernetesMemoryLimit;
  if (cfg.kubernetesScratchSizeLimit) {
    limits["ephemeral-storage"] = cfg.kubernetesScratchSizeLimit;
  }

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

  const podSecurityContext: Record<string, unknown> = {
    seccompProfile: { type: "RuntimeDefault" },
  };
  if (cfg.kubernetesRunAsNonRoot) {
    podSecurityContext.runAsNonRoot = true;
  }
  if (cfg.kubernetesRunAsUser !== undefined) {
    podSecurityContext.runAsUser = cfg.kubernetesRunAsUser;
    podSecurityContext.runAsGroup = cfg.kubernetesRunAsUser;
    podSecurityContext.fsGroup = cfg.kubernetesRunAsUser;
  }

  const emptyDirSpec = cfg.kubernetesScratchSizeLimit
    ? { sizeLimit: cfg.kubernetesScratchSizeLimit }
    : {};

  const { startupGraceMs, runGraceMs } = graceWindowsFor(timeoutMs);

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
      enableServiceLinks: false,
      automountServiceAccountToken: false,
      // Cover full poller startup budget (timeoutMs + startupGraceMs) plus full run budget
      // (timeoutMs + runGraceMs) + 30s so cold image pulls never cut test execution short.
      activeDeadlineSeconds: Math.max(
        120,
        Math.ceil((2 * timeoutMs + startupGraceMs + runGraceMs) / 1000) + 30,
      ),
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
      securityContext: podSecurityContext,
      containers: [
        {
          name: "shard",
          image: cfg.kubernetesImage,
          imagePullPolicy: cfg.kubernetesImagePullPolicy,
          command: [
            "/bin/sh",
            "-c",
            escapeK8sCommandArg(wrapperScript),
            "testfaf-shard",
            ...cmd.map(escapeK8sCommandArg),
          ],
          workingDir: "/workspace",
          env: envEntries,
          ...(Object.keys(resources).length > 0 ? { resources } : {}),
          securityContext: {
            allowPrivilegeEscalation: false,
            ...(cfg.kubernetesRunAsNonRoot ? { runAsNonRoot: true } : {}),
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
        { name: "workspace", emptyDir: emptyDirSpec },
        { name: "tmp", emptyDir: emptyDirSpec },
      ],
    },
  };
};

const isRetryableStatus = (status: number): boolean =>
  status === 408 || status === 429 || (status >= 500 && status <= 599);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

  const tls: Bun.TLSOptions | undefined = /^https:/i.test(conn.apiServer)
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

const k8sRequestWithRetry = async (
  conn: KubernetesConnection,
  method: "GET" | "DELETE",
  path: string,
  maxAttempts = 3,
): Promise<{ status: number; text: string }> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await k8sRequest(conn, method, path);
      if (!isRetryableStatus(res.status) || attempt === maxAttempts - 1) {
        return res;
      }
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts - 1) throw err;
    }
    await sleep(Math.min(1000, 100 * 2 ** attempt));
  }
  throw lastError ?? new Error(`Kubernetes API ${method} ${path} failed`);
};

/** Retries create POSTs only on 429 (explicitly rejected before persistence). */
const k8sPostWithRetry429 = async (
  conn: KubernetesConnection,
  path: string,
  body: unknown,
  maxAttempts = 3,
): Promise<{ status: number; text: string }> => {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await k8sRequest(conn, "POST", path, body);
    if (res.status !== 429 || attempt === maxAttempts - 1) return res;
    await sleep(Math.min(1500, 150 * 2 ** attempt));
  }
  throw new Error(`Kubernetes API POST ${path} failed after rate-limit retries`);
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

/**
 * Walks only real directories of the workspace tree (excluding `ARCHIVE_IGNORED_DIRS`),
 * emitting safe in-root symlinks (both files and directories) as POSIX tar symlinks so
 * canonical paths and aliases both survive with zero duplication or cycles, while blocking
 * any symlink escaping `rootDir`. Counts exact uncompressed tar framing overhead (headers,
 * padding, PAX records) before reading files, throws on unreadable accepted files, and
 * verifies every existing `req.shardFiles` target is included in the archive.
 */
export const collectArchiveChunks = (
  req: SandboxExecRequest,
  maxChunkBytes = MAX_CONFIGMAP_RAW_BYTES,
  maxUncompressedBytes = MAX_UNCOMPRESSED_ARCHIVE_BYTES,
): ReadonlyArray<{ readonly key: string; readonly base64: string }> => {
  const realRoot = Fs.realpathSync(req.rootDir);
  const realRootPrefix = realRoot.endsWith(Path.sep) ? realRoot : `${realRoot}${Path.sep}`;

  type CollectedItem =
    | { readonly kind: "file"; readonly path: string; readonly abs: string; readonly mode: number }
    | {
        readonly kind: "symlink";
        readonly path: string;
        readonly linkname: string;
        readonly targetRel: string;
      };

  const collected: Array<CollectedItem> = [];
  const archivedPaths = new Set<string>();
  const archivedDirs = new Set<string>();
  // Start with the 1024-byte end-of-archive zero trailer.
  let totalUncompressedBytes = 1024;

  const accountBytes = (delta: number) => {
    totalUncompressedBytes += delta;
    if (totalUncompressedBytes > maxUncompressedBytes) {
      throw new Error(
        `Kubernetes shard workspace exceeded ${maxUncompressedBytes} uncompressed bytes (including tar framing) before compression.`,
      );
    }
  };

  const stack: Array<{ abs: string; rel: string }> = [{ abs: realRoot, rel: "" }];
  while (stack.length > 0) {
    const { abs, rel } = stack.pop()!;
    const dirEntries = Fs.readdirSync(abs, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const e of dirEntries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = Path.join(abs, e.name);
      const safeRel = normalizeRelPath(childRel);

      if (e.isDirectory()) {
        if (ARCHIVE_IGNORED_DIRS.has(e.name)) continue;
        const realChild = Fs.realpathSync(childAbs);
        if (!realChild.startsWith(realRootPrefix)) continue;
        archivedDirs.add(safeRel);
        stack.push({ abs: childAbs, rel: safeRel });
        continue;
      }

      if (e.isSymbolicLink()) {
        // Preserve in-root symlinks as relative tar symlinks; target filter below drops links
        // pointing into excluded directories so symlinks named like e.g. `build -> src` still work.
        let realTarget: string;
        try {
          realTarget = Fs.realpathSync(childAbs);
        } catch {
          continue;
        }
        if (realTarget !== realRoot && !realTarget.startsWith(realRootPrefix)) continue;
        const relTarget = Path.relative(Path.dirname(childAbs), realTarget).replace(/\\/g, "/") || ".";
        const targetRel =
          realTarget === realRoot
            ? ""
            : Path.relative(realRoot, realTarget).replace(/\\/g, "/");
        accountBytes(estimateTarEntryBytes(safeRel, 0, relTarget));
        collected.push({ kind: "symlink", path: safeRel, linkname: relTarget, targetRel });
        continue;
      }

      if (e.isFile()) {
        const stat = Fs.statSync(childAbs);
        accountBytes(estimateTarEntryBytes(safeRel, stat.size));
        const isExecutable = (stat.mode & 0o111) !== 0;
        collected.push({
          kind: "file",
          path: safeRel,
          abs: childAbs,
          mode: isExecutable ? 0o755 : 0o644,
        });
        archivedPaths.add(safeRel);
      }
    }
  }

  // Track directories that already have a materialized file/symlink beneath them so empty
  // directories targeted by symlinks get explicit directory entries and never dangle.
  const populatedDirs = new Set<string>();
  const markAncestorsPopulated = (relPath: string) => {
    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i++) populatedDirs.add(parts.slice(0, i).join("/"));
  };
  for (const item of collected) {
    if (item.kind === "file") markAncestorsPopulated(item.path);
  }

  // Drop symlinks whose canonical target lives under an excluded directory (would dangle in Pod).
  const neededEmptyDirs = new Set<string>();
  const archivedSymlinks = new Map<string, string>();
  const kept = collected.filter((item) => {
    if (item.kind !== "symlink") return true;
    const targetArchived =
      item.targetRel === "" ||
      archivedPaths.has(item.targetRel) ||
      archivedDirs.has(item.targetRel);
    if (targetArchived) {
      archivedPaths.add(item.path);
      archivedSymlinks.set(item.path, item.linkname);
      if (item.targetRel && archivedDirs.has(item.targetRel) && !populatedDirs.has(item.targetRel)) {
        neededEmptyDirs.add(item.targetRel);
      }
    }
    return targetArchived;
  });

  // Step-by-step archive path resolver (follows archived symlinks with hop limit) so nested
  // symlinks traversing excluded intermediate directories (e.g. `current/dist/link.test.ts`)
  // are rejected while non-canonical valid paths (`test//a.test.ts`, `test/../test/a.test.ts`,
  // absolute paths under `realRoot`) succeed.
  const isPathReachableInArchive = (relPath: string): boolean => {
    let queue = relPath.split("/").filter(Boolean);
    let current = "";
    let hops = 0;
    while (queue.length > 0) {
      const seg = queue.shift()!;
      const next = current ? `${current}/${seg}` : seg;
      const linkTarget = archivedSymlinks.get(next);
      if (linkTarget !== undefined) {
        if (++hops > 40) return false;
        const resolved = Path.posix.normalize(Path.posix.join(current, linkTarget));
        if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/")) return false;
        const targetSegs = resolved === "." ? [] : resolved.split("/").filter(Boolean);
        queue = [...targetSegs, ...queue];
        current = "";
        continue;
      }
      if (queue.length === 0) {
        return archivedPaths.has(next) || archivedDirs.has(next);
      }
      if (!archivedDirs.has(next)) return false;
      current = next;
    }
    return true;
  };

  // Verify every selected shard test file/package resolves inside the extracted archive.
  for (const seed of req.shardFiles ?? []) {
    const seedAbs = Path.resolve(realRoot, seed);
    if (!Fs.existsSync(seedAbs)) continue;
    const relFromRoot = Path.relative(realRoot, seedAbs).replace(/\\/g, "/");
    if (relFromRoot === ".." || relFromRoot.startsWith("../")) {
      throw new Error(`Kubernetes shard file "${seed}" is outside the workspace root.`);
    }
    if (relFromRoot === "" || relFromRoot === ".") continue;

    const realSeed = Fs.realpathSync(seedAbs);
    const canonicalRel =
      realSeed === realRoot ? "" : Path.relative(realRoot, realSeed).replace(/\\/g, "/");
    const targetArchived =
      (realSeed === realRoot || realSeed.startsWith(realRootPrefix)) &&
      (canonicalRel === "" || archivedPaths.has(canonicalRel) || archivedDirs.has(canonicalRel));

    if (!targetArchived || !isPathReachableInArchive(relFromRoot)) {
      throw new Error(
        `Kubernetes shard file "${relFromRoot}" resolves to an excluded or unarchived target (check excluded directories in deploy/kubernetes/README.md).`,
      );
    }
  }

  for (const dirRel of [...neededEmptyDirs].sort()) {
    accountBytes(estimateTarEntryBytes(`${dirRel}/`, 0));
  }

  kept.sort((a, b) => a.path.localeCompare(b.path));
  const entries: Array<TarEntry> = [];
  for (const dirRel of [...neededEmptyDirs].sort()) {
    entries.push({ path: dirRel, content: Buffer.alloc(0), mode: 0o755, isDirectory: true });
  }
  for (const item of kept) {
    if (item.kind === "symlink") {
      entries.push({
        path: item.path,
        content: Buffer.alloc(0),
        mode: 0o777,
        linkname: item.linkname,
      });
    } else {
      entries.push({
        path: item.path,
        content: Fs.readFileSync(item.abs),
        mode: item.mode,
      });
    }
  }

  const archive = createTarGzArchive(entries);
  if (archive.length > MAX_TOTAL_ARCHIVE_BYTES) {
    throw new Error(
      `Kubernetes shard archive exceeded ${MAX_TOTAL_ARCHIVE_BYTES} bytes (${archive.length} bytes compressed across ${entries.length} files).`,
    );
  }

  const chunks: Array<{ key: string; base64: string }> = [];
  for (let offset = 0, idx = 0; offset < archive.length; offset += maxChunkBytes, idx++) {
    const slice = archive.subarray(
      offset,
      Math.min(offset + maxChunkBytes, archive.length),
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
 * 1. Packs the contained workspace tree into immutable ConfigMap chunk(s).
 * 2. Creates a locked-down Pod (`restartPolicy: Never`, `enableServiceLinks: false`,
 *    `automountServiceAccountToken: false`, `runAsNonRoot` by default).
 * 3. Polls Pod status with transient-error retries until completion.
 * 4. Reads container logs (with retries), reconciles Pod/container status with the
 *    nonce-framed envelope so failed Pods never return exit 0.
 * 5. Always attempts bounded-retry deletion of the Pod and ConfigMap(s) in `finally`.
 */
export const executeInKubernetesPod = async (
  cfg: TestfafConfigData,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  if (req.cmd.length === 0) {
    throw new Error("Kubernetes shard command cannot be empty.");
  }

  const conn = await resolveKubernetesConnection(cfg);
  const ns = encodeURIComponent(conn.namespace);
  const shardId = Crypto.randomBytes(6).toString("hex");
  const nonce = Crypto.randomBytes(16).toString("hex");
  const podName = `testfaf-shard-${shardId}`;
  const chunks = collectArchiveChunks(req);

  const attemptedConfigMaps: Array<string> = [];
  let podAttempted = false;

  const deleteWithRetry = async (kind: string, name: string, path: string): Promise<void> => {
    try {
      const res = await k8sRequestWithRetry(conn, "DELETE", path, 3);
      if (res.status >= 200 && res.status < 300) return;
      if (res.status === 404) return;
      console.error(
        `[testfaf] warning: failed to delete Kubernetes ${kind} ${conn.namespace}/${name} (HTTP ${res.status})`,
      );
    } catch (err) {
      console.error(
        `[testfaf] warning: failed to delete Kubernetes ${kind} ${conn.namespace}/${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const cleanup = async (): Promise<void> => {
    const tasks: Array<Promise<void>> = [];
    if (podAttempted) {
      tasks.push(
        deleteWithRetry(
          "Pod",
          podName,
          `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}?gracePeriodSeconds=0&propagationPolicy=Background`,
        ),
      );
    }
    for (const cmName of attemptedConfigMaps) {
      tasks.push(
        deleteWithRetry(
          "ConfigMap",
          cmName,
          `/api/v1/namespaces/${ns}/configmaps/${encodeURIComponent(cmName)}?propagationPolicy=Background`,
        ),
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
      // Track before POST so ambiguous timeouts/5xx still trigger cleanup (404 ignored).
      attemptedConfigMaps.push(cmName);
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
      const cmRes = await k8sPostWithRetry429(
        conn,
        `/api/v1/namespaces/${ns}/configmaps`,
        cmBody,
      );
      assertK8sOk(`create ConfigMap ${cmName}`, cmRes);
    }

    // 2. Create the ephemeral shard Pod.
    const podCmd = rewriteShardCommandForPod(req.cmd, req.rootDir);
    const wrapperScript = buildShardWrapperScript(req.timeoutMs, nonce);
    const podBody = buildShardPodSpec({
      podName,
      namespace: conn.namespace,
      shardId,
      ...(req.shardIndex !== undefined ? { shardIndex: req.shardIndex } : {}),
      configMapNames: attemptedConfigMaps,
      wrapperScript,
      cmd: podCmd,
      env: req.env,
      timeoutMs: req.timeoutMs,
      cfg,
    });
    podAttempted = true;
    const podRes = await k8sPostWithRetry429(
      conn,
      `/api/v1/namespaces/${ns}/pods`,
      podBody,
    );
    assertK8sOk(`create Pod ${podName}`, podRes);

    // 3. Poll Pod status (retrying transient 429/5xx/network blips) until completion or timeout.
    const pollIntervalMs =
      Number.isFinite(cfg.kubernetesPollIntervalMs) && cfg.kubernetesPollIntervalMs > 0
        ? Math.max(25, cfg.kubernetesPollIntervalMs)
        : 250;
    const { startupGraceMs, runGraceMs } = graceWindowsFor(req.timeoutMs);
    let finalPod: K8sPodObject | null = null;
    let lastSchedulingMessage = "";
    let lastPollError: string | null = null;
    let timedOut = false;

    while (true) {
      let pod: K8sPodObject | null = null;
      try {
        const statusRes = await k8sRequest(
          conn,
          "GET",
          `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}`,
        );
        if (isRetryableStatus(statusRes.status)) {
          lastPollError = `HTTP ${statusRes.status}`;
        } else {
          assertK8sOk(`get Pod ${podName}`, statusRes);
          pod = JSON.parse(statusRes.text) as K8sPodObject;
          lastPollError = null;
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Kubernetes API get Pod")) {
          throw err;
        }
        lastPollError = err instanceof Error ? err.message : String(err);
      }

      if (pod) {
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
      }

      const now = performance.now();
      if (readyAt !== undefined) {
        if (now - readyAt > req.timeoutMs + runGraceMs) {
          // If the Kubernetes API was unreachable when the deadline expired, surface an
          // infrastructure error rather than misclassifying an API outage as a test timeout.
          if (pod === null && lastPollError !== null) {
            throw new Error(
              `Kubernetes API polling for Pod ${podName} failed before terminal status could be confirmed (${lastPollError})`,
            );
          }
          timedOut = true;
          finalPod = pod;
          break;
        }
      } else if (now - startedAt > req.timeoutMs + startupGraceMs) {
        if (pod === null && lastPollError !== null) {
          throw new Error(
            `Kubernetes API polling for Pod ${podName} failed during startup (${lastPollError})`,
          );
        }
        timedOut = true;
        finalPod = pod;
        break;
      }

      await sleep(pollIntervalMs);
    }

    // If the Pod never started running before timing out, report a backend startup error
    // rather than misclassifying cluster scheduling/pull delays as a test timeout (exit 124).
    if (timedOut && readyAt === undefined) {
      const detail = lastSchedulingMessage
        ? `: ${lastSchedulingMessage}`
        : finalPod?.status?.message
          ? `: ${finalPod.status.message}`
          : "";
      throw new Error(
        `Kubernetes shard Pod ${podName} did not start within ${req.timeoutMs + startupGraceMs}ms${detail}`,
      );
    }

    const terminated = (
      finalPod?.status?.containerStatuses?.find((c) => c.name === "shard") ??
      finalPod?.status?.containerStatuses?.[0]
    )?.state?.terminated;

    // 4. Fetch container logs with retries.
    let rawLogs = "";
    let logsFetched = false;
    try {
      const logRes = await k8sRequestWithRetry(
        conn,
        "GET",
        `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}/log?container=shard`,
        3,
      );
      if (logRes.status >= 200 && logRes.status < 300) {
        rawLogs = logRes.text;
        logsFetched = true;
      } else if (!timedOut && finalPod?.status?.phase === "Succeeded") {
        assertK8sOk(`get logs for Pod ${podName}`, logRes);
      }
    } catch (err) {
      if (!timedOut && finalPod?.status?.phase === "Succeeded") {
        throw err;
      }
    }

    const durationMs = Math.round(performance.now() - startedAt);
    const parsed = logsFetched ? parseShardEnvelope(rawLogs, nonce) : null;
    const podSucceeded = finalPod?.status?.phase === "Succeeded";
    const containerFailed =
      terminated !== undefined &&
      terminated.exitCode !== undefined &&
      terminated.exitCode !== 0;

    const truncationMarker = `__TESTFAF_TRUNCATED_${nonce}__`;
    if (parsed) {
      const didTimeout = timedOut || parsed.timedOut;
      let exitCode = didTimeout ? 124 : parsed.exitCode;
      let stderr = didTimeout
        ? `${parsed.stderr}\n[testfaf] shard timed out after ${req.timeoutMs}ms`.trimStart()
        : parsed.stderr;

      // Reconcile Pod/container terminal state: never accept exit 0 if the Pod or container failed.
      if (!didTimeout && exitCode === 0 && (!podSucceeded || containerFailed)) {
        exitCode =
          terminated?.exitCode && terminated.exitCode !== 0 ? terminated.exitCode : 1;
        const reason =
          terminated?.reason ?? finalPod?.status?.reason ?? finalPod?.status?.phase ?? "Failed";
        stderr = `${stderr}\n[testfaf] pod did not succeed (${reason}, exit ${exitCode})`.trimStart();
      }

      return {
        exitCode,
        stdout: truncateOutputPreservingJunit(parsed.stdout, truncationMarker),
        stderr: truncateOutputPreservingJunit(stderr, truncationMarker),
        durationMs,
        timedOut: didTimeout,
        ...(readyAt !== undefined ? { readyAt } : {}),
      };
    }

    const disruptionCond = finalPod?.status?.conditions?.find(
      (c) => c.type === "DisruptionTarget" && c.status === "True",
    );
    const podDeleted = Boolean(finalPod?.metadata?.deletionTimestamp);

    if (timedOut) {
      // Never misclassify a disrupted, externally deleted, or unreachable-node Pod as a test
      // timeout (exit 124), which would otherwise inflate mutation scores.
      if (disruptionCond || podDeleted || !logsFetched) {
        const detail = disruptionCond
          ? `DisruptionTarget (${disruptionCond.reason ?? "Disrupted"}: ${disruptionCond.message ?? "no details"})`
          : podDeleted
            ? "pod deleted externally before completion"
            : "pod logs unavailable after timeout (node may have been lost)";
        throw new Error(`Kubernetes shard Pod ${podName} infrastructure failure: ${detail}`);
      }
      return {
        exitCode: 124,
        stdout: truncateOutputPreservingJunit(rawLogs, truncationMarker),
        stderr: `[testfaf] kubernetes shard timed out after ${req.timeoutMs}ms`,
        durationMs,
        timedOut: true,
        ...(readyAt !== undefined ? { readyAt } : {}),
      };
    }

    // Never return a false-green exit 0 when a Succeeded Pod produced no valid shard envelope.
    if (podSucceeded) {
      throw new Error(
        `Kubernetes shard Pod ${podName} exited 0 but its logs did not contain a complete testfaf output envelope.`,
      );
    }

    // Surface infrastructure/admission/drain/preemption/startup failures without an envelope as
    // backend errors rather than test failures (which would trigger flake reruns or inflate
    // mutation scores). Keep container-level OOMKilled and normal container exits as shard failures.
    const podLevelReason = finalPod?.status?.reason;
    const containerInfraReason =
      terminated?.reason === "Evicted" ||
      terminated?.reason === "StartError" ||
      terminated?.reason === "ContainerCannotRun" ||
      terminated?.reason === "ContainerStatusUnknown";
    if (
      !terminated ||
      Boolean(podLevelReason) ||
      Boolean(disruptionCond) ||
      podDeleted ||
      containerInfraReason ||
      terminated.exitCode === 97 ||
      terminated.exitCode === 98
    ) {
      const detail =
        terminated?.exitCode === 98
          ? "shard workspace archive extraction failed (exit 98)"
          : terminated?.exitCode === 97
            ? "shard workspace setup failed (exit 97)"
            : disruptionCond
              ? `DisruptionTarget (${disruptionCond.reason ?? "Disrupted"}: ${disruptionCond.message ?? "no details"})`
              : podDeleted
                ? "pod deleted externally before completion"
                : !terminated
                  ? `pod failed before container ran (${podLevelReason ?? "Failed"}${finalPod?.status?.message ? `: ${finalPod.status.message}` : ""})`
                  : `${podLevelReason ?? terminated.reason ?? "infrastructure error"} (${finalPod?.status?.message ?? terminated.message ?? "no details"})`;
      throw new Error(`Kubernetes shard Pod ${podName} infrastructure failure: ${detail}`);
    }

    // Failed Pod without an envelope must never return exit 0.
    const exitCode =
      terminated?.exitCode && terminated.exitCode !== 0 ? terminated.exitCode : 1;
    const termNotes: Array<string> = [];
    if (terminated?.reason) {
      termNotes.push(
        `[testfaf] pod terminated (${terminated.reason}${terminated.message ? `: ${terminated.message}` : ""})`,
      );
    } else if (finalPod?.status?.message) {
      termNotes.push(`[testfaf] pod ended: ${finalPod.status.message}`);
    }
    if (!logsFetched) {
      termNotes.push("[testfaf] container logs unavailable");
    }

    return {
      exitCode,
      stdout: truncateOutputPreservingJunit(rawLogs, truncationMarker),
      stderr: truncateOutputPreservingJunit(termNotes.join("\n"), truncationMarker),
      durationMs,
      timedOut: exitCode === 124,
      ...(readyAt !== undefined ? { readyAt } : {}),
    };
  } finally {
    await cleanup();
  }
};
