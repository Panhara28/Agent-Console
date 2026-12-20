import type {
  AgentFinding,
  FixPlanResult,
  JobLimits,
  JobUsage,
  RunType,
  SourceCheck,
} from "@agent-console/shared";
import type { ChangeResult } from "./change-lines.js";
import type { Source } from "../source/github-source.js";

/**
 * What a runner gets. There is no prompt, tool list or flag here: the sandbox's side chooses those
 * from the job type, so a compromised worker can't.
 */
export interface AgentRequest {
  jobId: string;
  type: RunType;
  /** The finding to explain or to fix: for those jobs, and for no other. Untrusted. */
  finding?: AgentFinding;
  /** The approved plan: for an implement_fix job, and for no other. Untrusted. */
  plan?: FixPlanResult;
  limits: JobLimits;
  source: Source;
  /** The runner must stop the agent and destroy its sandbox when this aborts. */
  signal: AbortSignal;
}

/** What happens meanwhile. Every text is untrusted. */
export type AgentEvent =
  /** The unpacked source matches GitHub's list. */
  | { type: "source_checked"; check: Extract<SourceCheck, { ok: true }> }
  | { type: "log"; source: "agent" | "tool"; text: string }
  /** Totals so far, subagents included. */
  | { type: "usage"; usage: JobUsage };

export type AgentResult =
  /** `change` only for an implement_fix job: what the sandbox made of the answer's edits. */
  | { outcome: "completed"; text: string; usage: JobUsage; change?: ChangeResult }
  | { outcome: "turn_limit" | "cost_limit"; usage: JobUsage }
  | { outcome: "failed"; detail: string; usage: JobUsage }
  /** The agent never started. */
  | { outcome: "source_rejected"; check: Extract<SourceCheck, { ok: false }> };

/**
 * Runs one agent in a sandbox of its own. The generator yields events and returns the result. When
 * it ends, for whatever reason, the sandbox is gone. A throw means the sandbox itself failed.
 */
export interface AgentRunner {
  run(request: AgentRequest): AsyncGenerator<AgentEvent, AgentResult, void>;
  /** Whether a sandbox is free now. When it isn't, the job stays queued in the API. */
  ready?(): Promise<boolean>;
}

export const NO_USAGE: JobUsage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
