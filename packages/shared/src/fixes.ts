import { z } from "zod";
import { untrustedText } from "./text";

// Phase 5, the fix flow (docs/plans/phase-5.md): a plan_fix run writes a plan, an approver approves
// it, and an implement_fix run returns a change set that the API turns into a draft pull request.
// Everything the agent writes is untrusted. The path rules below are the one definition that the
// sandbox, the worker and the API all apply.

export const FIX_PLAN_STATUSES = ["awaiting_approval", "approved", "rejected", "expired"] as const;
export const FixPlanStatusSchema = z.enum(FIX_PLAN_STATUSES);
export type FixPlanStatus = z.infer<typeof FixPlanStatusSchema>;

export const MAX_PLAN_SUMMARY_LENGTH = 500;
export const MAX_PLAN_TEXT_LENGTH = 20_000;
export const MAX_PLAN_FILES = 50;
export const MAX_CHANGE_SUMMARY_LENGTH = 2_000;
export const MAX_CHANGE_FILES = 20;
export const MAX_CHANGE_FILE_BYTES = 256 * 1024;
export const MAX_CHANGE_TOTAL_BYTES = 1024 * 1024;
export const MAX_CHANGE_PATH_BYTES = 1_024;
/** The edits in the agent's answer. A file may have several; the result is at most 20 files. */
export const MAX_EDITS = 100;
export const FIX_REASON_MIN_LENGTH = 10;
export const FIX_COMMENT_MAX_LENGTH = 1_000;

/** Codes of the API's refusals, so the UI can tell them apart. */
export const SELF_APPROVAL_FORBIDDEN = "self_approval_forbidden" as const;
export const PLAN_NOT_AWAITING = "plan_not_awaiting" as const;
export const FIX_ALREADY_ACTIVE = "fix_already_active" as const;
export const FINDING_NOT_OPEN = "finding_not_open" as const;

/** What a plan_fix job answers. All of it is untrusted and shown as plain text. */
export const FixPlanResultSchema = z
  .object({
    summary: untrustedText(MAX_PLAN_SUMMARY_LENGTH).min(1),
    text: untrustedText(MAX_PLAN_TEXT_LENGTH).min(1),
    /** The files the plan expects to change. A hint for the approver, not a limit. */
    files: z.array(untrustedText(MAX_CHANGE_PATH_BYTES).min(1)).max(MAX_PLAN_FILES),
  })
  .strict();
export type FixPlanResult = z.infer<typeof FixPlanResultSchema>;

/** Paths an agent may never change, whatever the plan says. Compared in lower case. */
const DENIED_PATHS = [".gitmodules", ".gitattributes", ".mcp.json"] as const;
const DENIED_DIRECTORIES = [".github", ".claude"] as const;
const DENIED_NAMES = ["claude.md"] as const;
// Control, bidi and zero-width characters: they make a path look like another one.
// eslint-disable-next-line no-control-regex -- the point is to refuse control characters
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u;

/**
 * Why a path can't be part of a change set, or null when it can. Relative, normalised (NFC), no
 * `..` or `.` segments, no backslash or control character, no `.git` segment in any case, and none
 * of the denied files and directories. Whether the file exists, and whether a symbolic link is on
 * its way, is for the sandbox to check against the tree.
 */
export function changePathProblem(path: string): string | null {
  if (path.length === 0) return "is empty";
  if (new TextEncoder().encode(path).length > MAX_CHANGE_PATH_BYTES) return "is too long";
  if (path !== path.normalize("NFC")) return "is not normalised";
  if (path.startsWith("/")) return "is absolute";
  if (path.includes("\\")) return "has a backslash";
  if (CONTROL.test(path)) return "has a control character";
  const segments = path.split("/");
  if (segments.some((segment) => segment === "")) return "has an empty segment";
  if (segments.some((segment) => segment === "." || segment === ".."))
    return "has a . or .. segment";
  const lower = segments.map((segment) => segment.toLowerCase());
  if (lower.includes(".git")) return "is inside .git";
  const first = lower[0] ?? "";
  const last = lower.at(-1) ?? "";
  if (
    (DENIED_PATHS as readonly string[]).includes(lower.join("/")) ||
    (DENIED_DIRECTORIES as readonly string[]).includes(first) ||
    (DENIED_NAMES as readonly string[]).includes(last)
  ) {
    return "is a file the agent may not change";
  }
  return null;
}

const ChangePathSchema = z.string().superRefine((path, context) => {
  const problem = changePathProblem(path);
  if (problem) context.addIssue({ code: "custom", message: `The path ${problem}` });
});

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** A file's text: well-formed, without a NUL, at most 256 KB. */
const FileTextSchema = untrustedText(MAX_CHANGE_FILE_BYTES).refine(
  (text) => !text.includes("\u0000") && utf8Bytes(text) <= MAX_CHANGE_FILE_BYTES,
  "must be text without NUL, at most 256 KB",
);

/** One edit in an implement_fix answer. The sandbox applies them; the agent never writes a file. */
export const ChangeEditSchema = z.discriminatedUnion("kind", [
  /** `oldText` must occur exactly once in the file. */
  z
    .object({
      kind: z.literal("replace"),
      path: ChangePathSchema,
      oldText: FileTextSchema.min(1),
      newText: FileTextSchema,
    })
    .strict(),
  z.object({ kind: z.literal("create"), path: ChangePathSchema, content: FileTextSchema }).strict(),
  z.object({ kind: z.literal("delete"), path: ChangePathSchema }).strict(),
]);
export type ChangeEdit = z.infer<typeof ChangeEditSchema>;

/** The one JSON block in an implement_fix answer. */
export const ImplementResultSchema = z
  .object({
    summary: untrustedText(MAX_CHANGE_SUMMARY_LENGTH).min(1),
    edits: z.array(ChangeEditSchema).min(1).max(MAX_EDITS),
  })
  .strict();
export type ImplementResult = z.infer<typeof ImplementResultSchema>;

export const FILE_MODES = ["100644", "100755"] as const;

/** One file as the change set holds it: the whole new text, which the API sends to GitHub. */
export const ChangeFileSchema = z
  .object({
    path: ChangePathSchema,
    action: z.enum(["create", "modify", "delete"]),
    /** From the reviewed commit's tree (the worker adds it); 100644 for a new file. */
    mode: z.enum(FILE_MODES),
    /** The whole file after the change. Absent for a delete. */
    content: FileTextSchema.optional(),
  })
  .strict()
  .refine((file) => (file.action === "delete") === (file.content === undefined), {
    message: "A delete has no content, and any other change has",
  });
export type ChangeFile = z.infer<typeof ChangeFileSchema>;

/** What the worker sends to the API for an implement_fix job. The API checks it again. */
export const ChangeSetSchema = z
  .object({
    summary: untrustedText(MAX_CHANGE_SUMMARY_LENGTH).min(1),
    files: z.array(ChangeFileSchema).min(1).max(MAX_CHANGE_FILES),
  })
  .strict()
  .superRefine((set, context) => {
    const seen = new Set<string>();
    let bytes = 0;
    for (const file of set.files) {
      // GitHub treats paths as case-sensitive but a checkout on macOS doesn't.
      const key = file.path.toLowerCase();
      if (seen.has(key)) {
        context.addIssue({ code: "custom", message: "A path appears twice", path: ["files"] });
        return;
      }
      seen.add(key);
      bytes += file.content === undefined ? 0 : utf8Bytes(file.content);
    }
    if (bytes > MAX_CHANGE_TOTAL_BYTES) {
      context.addIssue({ code: "custom", message: "The change set is too large", path: ["files"] });
    }
  });
export type ChangeSet = z.infer<typeof ChangeSetSchema>;

/** POST /runs/:id/plan/approve. The comment is the approver's own words. */
export const ApprovePlanRequestSchema = z
  .object({ comment: untrustedText(FIX_COMMENT_MAX_LENGTH).optional() })
  .strict();
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequestSchema>;

/** POST /runs/:id/plan/reject. */
export const RejectPlanRequestSchema = z
  .object({
    reason: untrustedText(FIX_COMMENT_MAX_LENGTH)
      .transform((text) => text.trim())
      .pipe(z.string().min(FIX_REASON_MIN_LENGTH)),
  })
  .strict();
export type RejectPlanRequest = z.infer<typeof RejectPlanRequestSchema>;
