// What the gateway allows, whatever the sandbox, the worker or the broker asks for. Changing the
// CLI version in the sandbox image can need changes here: record its requests again.

/**
 * Dollars per million tokens, which is the same as millionths of a dollar per token. Standard
 * speed, 5-minute cache. Checked 2026-12-16; check again when a model is added.
 */
export const MODEL_PRICES = {
  "claude-opus-5-5": { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
} as const;
export type Model = keyof typeof MODEL_PRICES;
export const MODELS = Object.keys(MODEL_PRICES) as [Model, ...Model[]];

/** The sandbox image sets CLAUDE_CODE_MAX_OUTPUT_TOKENS to this: the CLI's default is 128,000. */
export const MAX_OUTPUT_TOKENS = 32_000;

export const ANTHROPIC_VERSION = "2023-06-01";
/** What Claude Code 2.1.348 sends (recorded 2026-12-16). None adds a server tool or a price. */
export const ALLOWED_BETAS: ReadonlySet<string> = new Set([
  "claude-code-20250219",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "per-turn-control-2026-07-01",
  "mid-conversation-tool-changes-2026-07-01",
  "thinking-token-count-2026-05-13",
  "effort-2025-11-24",
  "thinking-display-updates-2026-08-18",
]);

/** The most one job gets. The same as SECURITY_REVIEW_LIMITS in the API, plus time to finish. */
export const MAX_JOB_COST_USD = 5;
export const MAX_JOB_SECONDS = 30 * 60 + 120;
/** 60 turns, with room for retries and token counts. */
export const MAX_JOB_REQUESTS = 200;
export const MAX_JOB_TOKENS = 20_000_000;
export const MAX_JOB_PARALLEL_REQUESTS = 8;
/** The broker runs one job at a time. This only bounds memory. */
export const MAX_ACTIVE_JOBS = 10;

/** About the model's whole context in plain text. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/**
 * Objects, lists and their members in one body. Millions of empty ones fit in MAX_BODY_BYTES, and
 * checking them would use up the memory. A long session needs a few thousand.
 */
export const MAX_JSON_VALUES = 50_000;
