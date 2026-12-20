import { z } from "zod";
import { AgentFindingSchema } from "./findings";
import {
  ChangeFileSchema,
  FixPlanResultSchema,
  MAX_CHANGE_FILES,
  MAX_CHANGE_SUMMARY_LENGTH,
} from "./fixes";
import { untrustedText } from "./text";

// What crosses the sandbox's boundary: the worker's input, and the first message back.

const PATH_LENGTH = 1_024;
const SHA = /^[0-9a-f]{40}$/;
/** Of each list in a failed check. Any one path fails the job. */
export const MAX_PATHS_REPORTED = 100;

/** One entry of GitHub's file list for the commit. */
export const SourceEntrySchema = z
  .object({
    /** Untrusted text, relative to the repository's root. */
    path: z.string().min(1).max(PATH_LENGTH),
    kind: z.enum(["file", "link", "submodule"]),
    /** Git's blob hash (for a submodule, the commit). */
    sha: z.string().regex(SHA),
  })
  .strict();
export type SourceEntry = z.infer<typeof SourceEntrySchema>;

/** Sent to the sandbox before the tarball, with its length in front (see apps/sandbox). */
export const SandboxInputSchema = z
  .object({
    commitSha: z.string().regex(SHA),
    entries: z.array(SourceEntrySchema).max(50_000),
    /** The finding to explain or to plan a fix for: for those jobs, and for no other. Untrusted text. */
    finding: AgentFindingSchema.optional(),
    /** The approved plan: for an implement_fix job, and for no other. Untrusted text. */
    plan: FixPlanResultSchema.optional(),
  })
  .strict();
export type SandboxInput = z.infer<typeof SandboxInputSchema>;

/** Content the review can't see. The run must say so. */
export const NotReviewedSchema = z
  .object({
    path: z.string().max(PATH_LENGTH),
    reason: z.enum(["submodule", "lfs_pointer"]),
  })
  .strict();
export type NotReviewed = z.infer<typeof NotReviewedSchema>;

const paths = z.array(z.string().max(PATH_LENGTH)).max(MAX_PATHS_REPORTED);

export const SourceCheckSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      files: z.number().int().min(0),
      notReviewed: z.array(NotReviewedSchema).max(50_000),
    })
    .strict(),
  /** Paths, all untrusted text. Each list is cut to MAX_PATHS_REPORTED. */
  z.object({ ok: z.literal(false), missing: paths, changed: paths, unexpected: paths }).strict(),
]);
export type SourceCheck = z.infer<typeof SourceCheckSchema>;

/** The sandbox's first line on stdout. */
export const SandboxSourceMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("source_checked"), check: SourceCheckSchema }).strict(),
  /** The tarball was refused before the check. The reason is the sandbox's own words. */
  z.object({ type: z.literal("archive_rejected"), reason: z.string().max(300) }).strict(),
]);
export type SandboxSourceMessage = z.infer<typeof SandboxSourceMessageSchema>;

/**
 * What the sandbox reads on stdin: the length of the file list (4 bytes, big-endian), the list as
 * JSON, then the gzipped tarball until the end. The worker writes it; the sandbox trusts none of it.
 */
export function encodeSandboxInput(input: SandboxInput, tarball: Uint8Array): Buffer {
  const list = Buffer.from(JSON.stringify(input));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(list.length);
  return Buffer.concat([length, list, tarball]);
}

// The broker's API, for the worker. POST /jobs/:id takes the sandbox's input as its body and
// answers with lines of BrokerLine: the container's output, wrapped, so the container can't write
// a line that looks like the broker's own.

export const BrokerJobQuerySchema = z
  .object({
    type: z.enum(["security_review", "explain_finding", "plan_fix", "implement_fix"]),
    maxTurns: z.coerce.number().int().positive(),
    maxCostUsd: z.coerce.number().positive(),
    timeLimitSeconds: z.coerce.number().int().positive(),
  })
  .strict();
export type BrokerJobQuery = z.infer<typeof BrokerJobQuerySchema>;

/** The longest line the broker passes on from a sandbox. */
export const MAX_SANDBOX_LINE_BYTES = 1024 * 1024;

export const BrokerSlotSchema = z.object({ free: z.boolean() }).strict();

const brokerUsage = z
  .object({
    turns: z.number().int().min(0),
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    costUsd: z.number().min(0),
  })
  .strict();

/**
 * What an implement_fix sandbox writes after the agent's lines: the edits of the agent's answer,
 * applied by the sandbox's own code to the checked source, one line per file (a line is at most
 * MAX_SANDBOX_LINE_BYTES). The worker takes these lines only from the sandbox's stdout, after
 * the agent has ended, and checks the whole change set again.
 */
export const SandboxChangeMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("change_file"), file: ChangeFileSchema }).strict(),
  /** The last line of a change set: its summary, and how many files came before. */
  z
    .object({
      type: z.literal("change_end"),
      summary: untrustedText(MAX_CHANGE_SUMMARY_LENGTH).min(1),
      files: z.number().int().min(1).max(MAX_CHANGE_FILES),
    })
    .strict(),
  /** The answer's edits can't become a change set. The reason is the sandbox's own words. */
  z.object({ type: z.literal("change_refused"), reason: z.string().max(300) }).strict(),
]);
export type SandboxChangeMessage = z.infer<typeof SandboxChangeMessageSchema>;

export const BrokerLineSchema = z.discriminatedUnion("t", [
  /** One line the sandbox wrote. Untrusted. */
  z.object({ t: z.literal("out"), line: z.string().max(MAX_SANDBOX_LINE_BYTES) }).strict(),
  /** The cost so far, from the gateway. */
  z.object({ t: z.literal("usage"), usage: brokerUsage }).strict(),
  z
    .object({
      t: z.literal("end"),
      reason: z.enum(["exited", "time_limit", "failed"]),
      exitCode: z.number().int().nullable(),
      usage: brokerUsage,
      /** False when the gateway couldn't say: the usage then counts the whole budget. */
      usageKnown: z.boolean(),
    })
    .strict(),
]);
export type BrokerLine = z.infer<typeof BrokerLineSchema>;
