import type { IterationResult, LaneId } from "../lib.ts";
import type { BenchTree, PreparedScenario } from "../prepare.ts";

export interface LaneContext {
  readonly tree: BenchTree;
  /** Scratch space owned by the lane (data dirs, reports). */
  readonly scratchDir: string;
  readonly log: (msg: string) => void;
}

export interface Lane {
  readonly id: LaneId;
  readonly label: string;
  /** Why this lane cannot run here (missing secret, CLI, ...); empty when it can. */
  readonly missing: () => ReadonlyArray<string>;
  /** Untimed: bring the lane to its warm state on the bench base (caches, records, boxes). */
  readonly warm: (ctx: LaneContext) => Promise<void>;
  /** Timed: hand over one fix diff on top of the warm base and wait for the verdict. */
  readonly iterate: (ctx: LaneContext, scenario: PreparedScenario, rep: number) => Promise<IterationResult>;
  readonly dispose?: (ctx: LaneContext) => Promise<void>;
}
