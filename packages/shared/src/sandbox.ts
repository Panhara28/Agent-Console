import { z } from "zod";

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
