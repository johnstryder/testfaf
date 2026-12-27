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
  readonly defaultTimeoutMs: number;
  readonly apiToken: string;
  /** Browser origins allowed to call /mcp and /v0 besides loopback ("*" allows any). */
  readonly mcpAllowedOrigins: ReadonlyArray<string>;
  /** `Host` names answered without a token, besides loopback and IP addresses ("*" allows any). */
  readonly allowedHosts: ReadonlyArray<string>;
  /** Folders `sourceDir` may name over HTTP and MCP; empty means any, on a loopback server only. */
  readonly sourceRoots: ReadonlyArray<string>;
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

const envList = (value: string | undefined): Array<string> =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

/** Whether only this machine can reach a server listening on `host`. */
export const isLoopbackHost = (host: string): boolean =>
  /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i.test(host);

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
    defaultIsolation: rawIso,
    defaultTimeoutMs:
      overrides?.defaultTimeoutMs ??
      Number(process.env.TESTFAF_TIMEOUT_MS ?? "60000"),
    apiToken: overrides?.apiToken ?? process.env.TESTFAF_API_TOKEN ?? "",
    mcpAllowedOrigins:
      overrides?.mcpAllowedOrigins ?? envList(process.env.TESTFAF_MCP_ALLOWED_ORIGINS),
    allowedHosts: overrides?.allowedHosts ?? envList(process.env.TESTFAF_ALLOWED_HOSTS),
    sourceRoots: overrides?.sourceRoots ?? envList(process.env.TESTFAF_SOURCE_ROOTS),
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
