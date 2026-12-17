/**
 * Pure helpers shared by the Cloudflare Worker and its tests. No Node/Bun imports.
 */
export const shellQuote = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

export interface ShardSetup {
  /** Changes whenever the dependency manifests change. */
  readonly key: string;
  /** Bash script run inside the work dir to install dependencies. */
  readonly script: string;
  readonly timeoutMs: number;
}

export interface ShardScriptInput {
  readonly workDir: string;
  readonly cmd: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly setup?: ShardSetup;
}

/** Exit code used when the dependency install (not the tests) failed. */
export const SETUP_FAILED = 96;

/**
 * Reads `path\tbase64` lines on stdin into `workDir`, installs dependencies when
 * their key changed since the last shard in this container, then runs the command.
 */
export const buildShardScript = (p: ShardScriptInput): string => {
  const dir = shellQuote(p.workDir);
  const stamp = shellQuote(`${p.workDir}.setup-key`);
  const key = shellQuote(p.setup?.key ?? "");
  const seconds = Math.ceil((p.timeoutMs ?? 60000) / 1000);
  const envExports = Object.entries(p.env ?? {})
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `export ${k}=${shellQuote(v)}; `)
    .join("");

  // Keep installed dependency dirs only when the same setup key is already in place.
  const clean = p.setup
    ? `if [ -d ${dir} ] && [ "$(cat ${stamp} 2>/dev/null)" = ${key} ]; then ` +
      `find ${dir} \\( -name node_modules -o -name .venv \\) -prune -o ! -type d -exec rm -f {} +; ` +
      `else rm -rf ${dir} ${stamp}; fi; `
    : `rm -rf ${dir} ${stamp}; `;

  const setup = p.setup
    ? `if [ "$(cat ${stamp} 2>/dev/null)" != ${key} ]; then ` +
      `timeout -k 5 ${Math.ceil(p.setup.timeoutMs / 1000)} bash -c ${shellQuote(p.setup.script)} ` +
      `> ${shellQuote(`${p.workDir}.setup.log`)} 2>&1 < /dev/null || ` +
      `{ echo "[testfaf] dependency install failed:" >&2; tail -c 8000 ${shellQuote(`${p.workDir}.setup.log`)} >&2; exit ${SETUP_FAILED}; }; ` +
      `printf %s ${key} > ${stamp}; fi; `
    : "";

  return (
    `${clean}mkdir -p ${dir} && cd ${dir} || exit 97; ` +
    `while IFS=$'\\t' read -r p b; do mkdir -p "$(dirname "$p")" && printf %s "$b" | base64 -d > "$p" || exit 98; done; ` +
    envExports +
    `export PATH=${dir}/node_modules/.bin:${dir}/.venv/bin:"$PATH"; ` +
    setup +
    `exec timeout -k 5 ${seconds} ${p.cmd.map(shellQuote).join(" ")}`
  );
};
