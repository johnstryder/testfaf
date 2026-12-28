import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { IsolationMode } from "./schema.ts";

export interface TestfafConfigData {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly maxConcurrency: number;
  readonly defaultIsolation: IsolationMode;
  /** Optional allowlist of isolation modes callers may request; empty allows all modes. */
  readonly allowedIsolations: ReadonlyArray<IsolationMode>;
  readonly defaultTimeoutMs: number;
  readonly apiToken: string;
  /** Browser origins allowed to call /mcp besides loopback ("*" allows any). */
  readonly mcpAllowedOrigins: ReadonlyArray<string>;
  readonly maxInlineFileBytes: number;
  readonly firecrackerBin: string;
  readonly firecrackerKernelPath: string;
  readonly firecrackerRootfsPath: string;
  readonly cloudflareSandboxUrl: string;
  readonly cloudflareSandboxToken: string;
  /** Cloudflare Container instance type per shard (e.g. standard-2 = 1 vCPU). */
  readonly cloudflareInstance: string;
  /** Cloudflare container image key: "sandbox" (all toolchains) or "bun" (small, fast cold start). */
  readonly cloudflareImage: string;
  /** Explicit Kubernetes API server URL (auto-detected from in-cluster SA or kubeconfig when empty). */
  readonly kubernetesApiServer: string;
  /** Optional explicit bearer token for the Kubernetes API. */
  readonly kubernetesToken: string;
  /** Optional path to CA certificate PEM for the Kubernetes API. */
  readonly kubernetesCaCertPath: string;
  /** Skip TLS verification when connecting to the Kubernetes API (dev/self-signed clusters only). */
  readonly kubernetesInsecureSkipTlsVerify: boolean;
  /** Explicit kubeconfig path (defaults to KUBECONFIG or ~/.kube/config when outside a cluster). */
  readonly kubernetesKubeconfig: string;
  /** Kubeconfig context override (defaults to current-context). */
  readonly kubernetesContext: string;
  /** Namespace where ephemeral shard Pods and ConfigMaps are created. */
  readonly kubernetesNamespace: string;
  /** Container image used for ephemeral shard Pods. */
  readonly kubernetesImage: string;
  /** Image pull policy for ephemeral shard Pods (Always, IfNotPresent, Never). */
  readonly kubernetesImagePullPolicy: string;
  /** Optional imagePullSecret name for private shard images. */
  readonly kubernetesImagePullSecret: string;
  /** Optional ServiceAccount name for shard Pods (token automount stays disabled). */
  readonly kubernetesServiceAccount: string;
  /** Optional Kubernetes RuntimeClassName for shard Pods (e.g. "kata" or "gvisor"). */
  readonly kubernetesRuntimeClassName: string;
  /** CPU request for each shard container (empty omits the request). */
  readonly kubernetesCpuRequest: string;
  /** CPU limit for each shard container (empty omits the limit). */
  readonly kubernetesCpuLimit: string;
  /** Memory request for each shard container (empty omits the request). */
  readonly kubernetesMemoryRequest: string;
  /** Memory limit for each shard container (empty omits the limit). */
  readonly kubernetesMemoryLimit: string;
  /** Enforce runAsNonRoot (Restricted Pod Security) on shard Pods (default true). */
  readonly kubernetesRunAsNonRoot: boolean;
  /** Numeric UID/GID/fsGroup used for shard Pods when non-root (default 1000; empty omits). */
  readonly kubernetesRunAsUser?: number;
  /** Size limit for ephemeral /workspace and /tmp volumes and ephemeral-storage (empty omits). */
  readonly kubernetesScratchSizeLimit: string;
  /** Pod status poll interval in milliseconds. */
  readonly kubernetesPollIntervalMs: number;
  readonly s3Endpoint: string;
  readonly s3Bucket: string;
}

/** Backwards-compatible alias. */
export type SnaptestConfigData = TestfafConfigData;

export class TestfafConfig extends Context.Service<
  TestfafConfig,
  TestfafConfigData
>()("TestfafConfig") {}

const REPO_FC_DIR = Path.resolve(import.meta.dir, "..", ".testfaf", "firecracker");

const resolveDefaultFcBin = (): string => {
  const local = Path.join(REPO_FC_DIR, "bin", "firecracker");
  if (Fs.existsSync(local)) return local;
  return "firecracker";
};

const resolveDefaultFcKernel = (): string => {
  const local = Path.join(REPO_FC_DIR, "images", "vmlinux");
  return Fs.existsSync(local) ? local : "";
};

const resolveDefaultFcRootfs = (): string => {
  const local = Path.join(REPO_FC_DIR, "images", "rootfs.ext4");
  return Fs.existsSync(local) ? local : "";
};

const parsePositiveIntEnv = (raw: string | undefined, fallback: number): number => {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
};

const parseNonNegativeIntEnv = (raw: string | undefined, fallback: number): number => {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
};

const parseAllowedIsolationsEnv = (raw: string | undefined): ReadonlyArray<IsolationMode> => {
  if (!raw || raw.trim() === "") return [];
  const tokens = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(
      `Invalid TESTFAF_ALLOWED_ISOLATIONS value "${raw}": must list at least one valid isolation mode (${[...VALID_ISOLATIONS].join(", ")})`,
    );
  }
  const unknown = tokens.filter((t) => !VALID_ISOLATIONS.has(t as IsolationMode));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid TESTFAF_ALLOWED_ISOLATIONS value "${raw}": unknown isolation mode(s) ${unknown.join(", ")} (valid: ${[...VALID_ISOLATIONS].join(", ")})`,
    );
  }
  return tokens as Array<IsolationMode>;
};

const parseBoolEnv = (raw: string | undefined, fallback: boolean): boolean => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  if (norm === "0" || norm === "false" || norm === "no") return false;
  return fallback;
};

const VALID_ISOLATIONS = new Set<IsolationMode>([
  "process",
  "namespace",
  "firecracker",
  "cloudflare",
  "kubernetes",
]);

export const defaultTestfafConfig = (
  overrides?: Partial<TestfafConfigData>,
): TestfafConfigData => {
  const dataDir =
    overrides?.dataDir ??
    process.env.TESTFAF_DATA_DIR ??
    Path.join(Os.tmpdir(), "testfaf-data");

  const rawIso =
    overrides?.defaultIsolation ??
    (process.env.TESTFAF_ISOLATION as IsolationMode | undefined) ??
    "process";

  const allowedIsolations: ReadonlyArray<IsolationMode> =
    overrides?.allowedIsolations ??
    parseAllowedIsolationsEnv(process.env.TESTFAF_ALLOWED_ISOLATIONS);

  const runAsNonRoot =
    overrides?.kubernetesRunAsNonRoot ??
    parseBoolEnv(process.env.TESTFAF_K8S_RUN_AS_NON_ROOT, true);

  const rawRunAsUser = process.env.TESTFAF_K8S_RUN_AS_USER;
  const kubernetesRunAsUser =
    overrides && "kubernetesRunAsUser" in overrides
      ? overrides.kubernetesRunAsUser
      : rawRunAsUser === undefined
        ? runAsNonRoot
          ? 1000
          : undefined
        : rawRunAsUser.trim() === ""
          ? undefined
          : parseNonNegativeIntEnv(rawRunAsUser, 1000);

  return {
    host: overrides?.host ?? process.env.TESTFAF_HOST ?? "127.0.0.1",
    // Guard against Kubernetes service-link env injection (`TESTFAF_PORT=tcp://<ip>:8787`),
    // while still allowing `0` for an OS-assigned ephemeral port.
    port: overrides?.port ?? parseNonNegativeIntEnv(process.env.TESTFAF_PORT, 8787),
    dataDir,
    maxConcurrency:
      overrides?.maxConcurrency ??
      parsePositiveIntEnv(
        process.env.TESTFAF_MAX_CONCURRENCY,
        Math.max(2, Os.cpus().length),
      ),
    defaultIsolation: rawIso,
    allowedIsolations,
    defaultTimeoutMs:
      overrides?.defaultTimeoutMs ??
      parsePositiveIntEnv(process.env.TESTFAF_TIMEOUT_MS, 60000),
    apiToken: overrides?.apiToken ?? process.env.TESTFAF_API_TOKEN ?? "",
    mcpAllowedOrigins:
      overrides?.mcpAllowedOrigins ??
      (process.env.TESTFAF_MCP_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    maxInlineFileBytes:
      overrides?.maxInlineFileBytes ??
      parsePositiveIntEnv(process.env.TESTFAF_MAX_FILE_BYTES, 10 * 1024 * 1024),
    firecrackerBin:
      overrides?.firecrackerBin ??
      process.env.TESTFAF_FIRECRACKER_BIN ??
      resolveDefaultFcBin(),
    firecrackerKernelPath:
      overrides?.firecrackerKernelPath ??
      process.env.TESTFAF_FIRECRACKER_KERNEL ??
      resolveDefaultFcKernel(),
    firecrackerRootfsPath:
      overrides?.firecrackerRootfsPath ??
      process.env.TESTFAF_FIRECRACKER_ROOTFS ??
      resolveDefaultFcRootfs(),
    cloudflareSandboxUrl:
      overrides?.cloudflareSandboxUrl ??
      process.env.TESTFAF_CF_SANDBOX_URL ??
      "",
    cloudflareSandboxToken:
      overrides?.cloudflareSandboxToken ??
      process.env.TESTFAF_CF_SANDBOX_TOKEN ??
      "",
    cloudflareInstance:
      overrides?.cloudflareInstance ??
      process.env.TESTFAF_CF_INSTANCE ??
      "standard-2",
    cloudflareImage:
      overrides?.cloudflareImage ?? process.env.TESTFAF_CF_IMAGE ?? "sandbox",
    kubernetesApiServer:
      overrides?.kubernetesApiServer ??
      process.env.TESTFAF_K8S_API_SERVER ??
      "",
    kubernetesToken:
      overrides?.kubernetesToken ?? process.env.TESTFAF_K8S_TOKEN ?? "",
    kubernetesCaCertPath:
      overrides?.kubernetesCaCertPath ?? process.env.TESTFAF_K8S_CA_CERT ?? "",
    kubernetesInsecureSkipTlsVerify:
      overrides?.kubernetesInsecureSkipTlsVerify ??
      parseBoolEnv(process.env.TESTFAF_K8S_INSECURE_SKIP_TLS_VERIFY, false),
    kubernetesKubeconfig:
      overrides?.kubernetesKubeconfig ??
      process.env.TESTFAF_K8S_KUBECONFIG ??
      "",
    kubernetesContext:
      overrides?.kubernetesContext ?? process.env.TESTFAF_K8S_CONTEXT ?? "",
    kubernetesNamespace:
      overrides?.kubernetesNamespace ?? process.env.TESTFAF_K8S_NAMESPACE ?? "",
    kubernetesImage:
      overrides?.kubernetesImage ??
      process.env.TESTFAF_K8S_IMAGE ??
      "ghcr.io/johnstryder/testfaf:latest",
    kubernetesImagePullPolicy:
      overrides?.kubernetesImagePullPolicy ??
      process.env.TESTFAF_K8S_IMAGE_PULL_POLICY ??
      "IfNotPresent",
    kubernetesImagePullSecret:
      overrides?.kubernetesImagePullSecret ??
      process.env.TESTFAF_K8S_IMAGE_PULL_SECRET ??
      "",
    kubernetesServiceAccount:
      overrides?.kubernetesServiceAccount ??
      process.env.TESTFAF_K8S_SERVICE_ACCOUNT ??
      "",
    kubernetesRuntimeClassName:
      overrides?.kubernetesRuntimeClassName ??
      process.env.TESTFAF_K8S_RUNTIME_CLASS ??
      "",
    kubernetesCpuRequest:
      overrides?.kubernetesCpuRequest ??
      process.env.TESTFAF_K8S_CPU_REQUEST ??
      "500m",
    kubernetesCpuLimit:
      overrides?.kubernetesCpuLimit ?? process.env.TESTFAF_K8S_CPU_LIMIT ?? "2",
    kubernetesMemoryRequest:
      overrides?.kubernetesMemoryRequest ??
      process.env.TESTFAF_K8S_MEMORY_REQUEST ??
      "512Mi",
    kubernetesMemoryLimit:
      overrides?.kubernetesMemoryLimit ??
      process.env.TESTFAF_K8S_MEMORY_LIMIT ??
      "2Gi",
    kubernetesRunAsNonRoot: runAsNonRoot,
    ...(kubernetesRunAsUser !== undefined ? { kubernetesRunAsUser } : {}),
    kubernetesScratchSizeLimit:
      overrides?.kubernetesScratchSizeLimit ??
      process.env.TESTFAF_K8S_SCRATCH_SIZE_LIMIT ??
      "1Gi",
    kubernetesPollIntervalMs:
      overrides?.kubernetesPollIntervalMs ??
      parsePositiveIntEnv(process.env.TESTFAF_K8S_POLL_INTERVAL_MS, 250),
    s3Endpoint: overrides?.s3Endpoint ?? process.env.TESTFAF_S3_ENDPOINT ?? "",
    s3Bucket: overrides?.s3Bucket ?? process.env.TESTFAF_S3_BUCKET ?? "",
  };
};

export const makeTestfafConfigLayer = (
  overrides?: Partial<TestfafConfigData>,
) => Layer.succeed(TestfafConfig, defaultTestfafConfig(overrides));

export const isFirecrackerAvailable = (cfg: TestfafConfigData): boolean => {
  const hasBin =
    Fs.existsSync(cfg.firecrackerBin) || Boolean(Bun.which(cfg.firecrackerBin));
  return Boolean(
    Fs.existsSync("/dev/kvm") &&
      hasBin &&
      cfg.firecrackerKernelPath &&
      Fs.existsSync(cfg.firecrackerKernelPath) &&
      cfg.firecrackerRootfsPath &&
      Fs.existsSync(cfg.firecrackerRootfsPath),
  );
};

export const IN_CLUSTER_SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

/**
 * Reports whether Kubernetes credentials/config files are present (explicit API server,
 * kubeconfig, or in-cluster ServiceAccount). Does not probe live cluster connectivity.
 */
export const isKubernetesConfigured = (cfg: TestfafConfigData): boolean => {
  if (cfg.kubernetesApiServer) return true;
  if (cfg.kubernetesKubeconfig) return Fs.existsSync(cfg.kubernetesKubeconfig);
  if (
    process.env.KUBERNETES_SERVICE_HOST &&
    process.env.KUBERNETES_SERVICE_PORT &&
    Fs.existsSync(Path.join(IN_CLUSTER_SA_DIR, "token"))
  ) {
    return true;
  }
  const envKubeconfigs = (process.env.KUBECONFIG ?? "")
    .split(Path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  if (envKubeconfigs.length > 0) {
    return envKubeconfigs.some((p) => Fs.existsSync(p));
  }
  const defaultKubeconfig = Path.join(Os.homedir(), ".kube", "config");
  return Fs.existsSync(defaultKubeconfig);
};
