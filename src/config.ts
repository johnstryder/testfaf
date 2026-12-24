import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { IsolationMode } from "./schema.ts";

export type BackendCoresConfig = Readonly<Partial<Record<IsolationMode, number>>>;

export interface TestfafConfigData {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly maxConcurrency: number;
  /**
   * Effective core count `C` per isolation backend (`process`, `namespace`, `firecracker`,
   * `cloudflare`). When a backend's entry is unset, a one-time `nproc` probe inside that
   * sandbox fills it in and caches the value.
   */
  readonly backendCores: BackendCoresConfig;
  readonly defaultIsolation: IsolationMode;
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

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

const resolveBackendCores = (
  overrides?: BackendCoresConfig,
): BackendCoresConfig => {
  const entries: Array<readonly [IsolationMode, number | undefined]> = [
    ["process", overrides?.process ?? parsePositiveInt(process.env.TESTFAF_PROCESS_CORES)],
    ["namespace", overrides?.namespace ?? parsePositiveInt(process.env.TESTFAF_NAMESPACE_CORES)],
    [
      "firecracker",
      overrides?.firecracker ?? parsePositiveInt(process.env.TESTFAF_FIRECRACKER_CORES),
    ],
    [
      "cloudflare",
      overrides?.cloudflare ??
        parsePositiveInt(
          process.env.TESTFAF_CLOUDFLARE_CORES ?? process.env.TESTFAF_CF_CORES,
        ),
    ],
  ];
  const out: Partial<Record<IsolationMode, number>> = {};
  for (const [mode, cores] of entries) {
    if (cores !== undefined && Number.isInteger(cores) && cores > 0) {
      out[mode] = cores;
    }
  }
  return out;
};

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

  return {
    host: overrides?.host ?? process.env.TESTFAF_HOST ?? "127.0.0.1",
    port: overrides?.port ?? Number(process.env.TESTFAF_PORT ?? "8787"),
    dataDir,
    maxConcurrency:
      overrides?.maxConcurrency ??
      Number(
        process.env.TESTFAF_MAX_CONCURRENCY ??
          String(Math.max(2, Os.cpus().length)),
      ),
    backendCores: resolveBackendCores(overrides?.backendCores),
    defaultIsolation: rawIso,
    defaultTimeoutMs:
      overrides?.defaultTimeoutMs ??
      Number(process.env.TESTFAF_TIMEOUT_MS ?? "60000"),
    apiToken: overrides?.apiToken ?? process.env.TESTFAF_API_TOKEN ?? "",
    mcpAllowedOrigins:
      overrides?.mcpAllowedOrigins ??
      (process.env.TESTFAF_MCP_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    maxInlineFileBytes:
      overrides?.maxInlineFileBytes ??
      Number(process.env.TESTFAF_MAX_FILE_BYTES ?? String(10 * 1024 * 1024)),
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
