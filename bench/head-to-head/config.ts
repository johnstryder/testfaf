/**
 * Pinned inputs of the head-to-head benchmark. Changing any of these changes what the numbers
 * mean: bump `METHOD_VERSION` and say why in METHOD.md.
 */
export const METHOD_VERSION = "1";

export const REPO = {
  url: "https://github.com/vuejs/core.git",
  /** Parent of both replayed fixes; every lane is warmed here. */
  baseSha: "0f8bc941937aa1b9c313bc30f5a85ac7ed45999e",
  packageManager: "pnpm@12.29.0",
} as const;

/**
 * Removed in one local "bench base" commit before anything runs, identically for every lane.
 * vuejs/core's e2e projects need a browser build; testfaf cannot scope a run to vitest
 * `--project`, so the tree itself is scoped instead.
 */
export const PRUNED_PATHS = ["packages/vue/__tests__/e2e"] as const;

/** The command every non-selecting lane runs, and the suite every lane is measured against. */
export const UNIT_ARGS = ["run", "--project", "unit*"] as const;

export interface Scenario {
  readonly id: "wide" | "leaf";
  readonly label: string;
  /** The real upstream fix whose diff (sha^..sha) is replayed onto the bench base. */
  readonly fixSha: string;
  readonly why: string;
}

export const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    id: "wide",
    label: "fix(watch): numeric deep per source (#15959)",
    fixSha: "b62a02c2e21b93fdc805d6209f8a174f264c1f64",
    why: "Fix in packages/reactivity, regression test in packages/runtime-core: wide blast radius, cross-package test.",
  },
  {
    id: "leaf",
    label: "fix(compiler-sfc): full base URLs in srcset (#16063)",
    fixSha: "c8a9af5ff7cca1908ccaa19ad31f4779750b4405",
    why: "compiler-sfc only: narrow blast radius, where test selection can pay off.",
  },
];

export const DEFAULT_REPS = 5;
