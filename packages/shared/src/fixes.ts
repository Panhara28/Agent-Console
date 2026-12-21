import { z } from "zod";
import { RunStatusSchema } from "./runs";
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

/**
 * The key under which two paths are the same file on a case-insensitive, normalising disk: NFKC
 * (so a long s or a ligature becomes its plain letters) and lower case. Not full Unicode case
 * folding, but the compatibility forms are covered.
 */
export const foldPath = (path: string) => path.normalize("NFKC").toLowerCase();

const ChangePathSchema = z.string().superRefine((path, context) => {
  const problem = changePathProblem(path);
  if (problem) context.addIssue({ code: "custom", message: `The path ${problem}` });
});

// Plan text is read by the approver, so it may not hide anything with direction or control
// characters. Line breaks and tabs are fine.
const HIDING =
  // eslint-disable-next-line no-control-regex -- the point is to refuse control characters
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u200b\u2028\u2029\u2060-\u2064\ufeff]/u;
const planText = (max: number) =>
  untrustedText(max).refine((text) => !HIDING.test(text), "has a control or direction character");

/** What a plan_fix job answers. All of it is untrusted and shown as plain text. */
export const FixPlanResultSchema = z
  .object({
    summary: planText(MAX_PLAN_SUMMARY_LENGTH).min(1),
    text: planText(MAX_PLAN_TEXT_LENGTH).min(1),
    /** The files the plan expects to change: a hint for the approver, with the change set's rules. */
    files: z.array(ChangePathSchema).max(MAX_PLAN_FILES),
  })
  .strict();
export type FixPlanResult = z.infer<typeof FixPlanResultSchema>;

/**
 * Paths an agent may never change, whatever the plan says. Compared in lower case. `.github` is
 * only read by GitHub at the root, but the other names are honoured wherever they are: a nested
 * `.claude/settings.json` runs hooks for whoever opens that folder, a nested `.gitattributes` can
 * hide a file's diff from the reviewer, and the editors' folders can run tasks on open.
 */
const DENIED_ROOT_DIRECTORIES = [".github"] as const;
const DENIED_DIRECTORIES = [".claude", ".cursor", ".vscode", ".devcontainer"] as const;
/** Lock files and package-manager or hook settings: they run code or change what is installed. */
const DENIED_DIRECTORIES_MORE = [".husky"] as const;
const DENIED_NAMES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
  ".pnpmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".gitmodules",
  ".gitattributes",
  ".mcp.json",
  "claude.md",
  "claude.local.md",
  "agents.md",
] as const;
/**
 * Control, format (bidi, zero-width, soft hyphen), line and paragraph separators, everything the
 * Unicode standard marks as default-ignorable (hangul fillers, variation selectors, tags), and
 * every whitespace except a plain space. They make a path look like another one.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;

/**
 * Why a path can't be part of a change set, or null when it can. Relative, normalised (NFC), no
 * `..` or `.` segments, no backslash and no invisible character, no `.git` segment in any case, no
 * segment that Windows would read as another name (a trailing dot or space, a colon, an 8.3 short
 * name), and none of the denied files and directories. Whether the file exists, and whether a
 * symbolic link is on its way, is for the sandbox to check against the tree.
 */
export function changePathProblem(path: string): string | null {
  if (path.length === 0) return "is empty";
  if (new TextEncoder().encode(path).length > MAX_CHANGE_PATH_BYTES) return "is too long";
  if (path !== path.normalize("NFC")) return "is not normalised";
  if (path.startsWith("/")) return "is absolute";
  if (path.includes("\\")) return "has a backslash";
  if (INVISIBLE.test(path)) return "has an invisible character";
  const segments = path.split("/");
  if (segments.some((segment) => segment === "")) return "has an empty segment";
  if (segments.some((segment) => segment === "." || segment === ".."))
    return "has a . or .. segment";
  if (segments.some((segment) => /[. ]$/.test(segment) || segment.includes(":"))) {
    return "has a segment that Windows reads as another name";
  }
  if (segments.some((segment) => /~\d/.test(segment))) return "has a short-name segment";
  const lower = segments.map((segment) => foldPath(segment));
  if (lower.includes(".git")) return "is inside .git";
  const last = lower.at(-1) ?? "";
  if (
    DENIED_ROOT_DIRECTORIES.some((name) => lower[0] === name) ||
    DENIED_DIRECTORIES.some((name) => lower.includes(name)) ||
    DENIED_DIRECTORIES_MORE.some((name) => lower.includes(name)) ||
    (DENIED_NAMES as readonly string[]).includes(last)
  ) {
    return "is a file the agent may not change";
  }
  return null;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** A file's text: well-formed, without a NUL, at most 256 KB. */
const FileTextSchema = untrustedText(MAX_CHANGE_FILE_BYTES).refine(
  (text) => !text.includes("\u0000") && utf8Bytes(text) <= MAX_CHANGE_FILE_BYTES,
  "must be text without NUL, at most 256 KB",
);

/**
 * Text that an edit adds: no control, direction or zero-width character, which would hide code
 * from the reviewer (the "Trojan Source" attacks). Tabs and line breaks are fine.
 */
const AddedTextSchema = FileTextSchema.refine(
  (text) => !HIDING.test(text),
  "has a control or direction character",
);

/** One edit in an implement_fix answer. The sandbox applies them; the agent never writes a file. */
export const ChangeEditSchema = z.discriminatedUnion("kind", [
  /** `oldText` must occur exactly once in the file. */
  z
    .object({
      kind: z.literal("replace"),
      path: ChangePathSchema,
      oldText: FileTextSchema.min(1),
      newText: AddedTextSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal("create"), path: ChangePathSchema, content: AddedTextSchema })
    .strict(),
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

/** The files of a change set: no path twice (GitHub keeps case, a checkout on macOS doesn't), and a size limit. */
export const ChangeFilesSchema = z
  .array(ChangeFileSchema)
  .min(1)
  .max(MAX_CHANGE_FILES)
  .superRefine((files, context) => {
    const seen = new Set<string>();
    let bytes = 0;
    for (const file of files) {
      const key = foldPath(file.path);
      if (seen.has(key)) {
        context.addIssue({ code: "custom", message: "A path appears twice" });
        return;
      }
      seen.add(key);
      bytes += file.content === undefined ? 0 : utf8Bytes(file.content);
    }
    if (bytes > MAX_CHANGE_TOTAL_BYTES) {
      context.addIssue({ code: "custom", message: "The change set is too large" });
    }
  });

/** What the worker sends to the API for an implement_fix job. The API checks it again. */
export const ChangeSetSchema = z
  .object({
    summary: untrustedText(MAX_CHANGE_SUMMARY_LENGTH).min(1),
    files: ChangeFilesSchema,
  })
  .strict();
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

/**
 * What an implement_fix run made, and where it stands on GitHub. Every text is untrusted; the URL
 * can only be a pull request of github.com (the schema refuses any other).
 */
export const FixChangeViewSchema = z
  .object({
    summary: z.string(),
    files: z.array(
      z
        .object({
          path: z.string(),
          action: z.enum(["create", "modify", "delete"]),
          bytes: z.number().int().min(0),
          /** The approved plan didn't list this file. */
          unlisted: z.boolean(),
        })
        .strict(),
    ),
    /** Why no pull request opened, when publishing failed. */
    publishError: z
      .enum(["branch_exists", "github_refused", "not_approved", "draft_unsupported"])
      .nullable(),
    /** Null until the pull request is open. */
    pullRequest: z
      .object({
        number: z.number().int(),
        url: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+$/),
        state: z.enum(["open", "closed", "merged"]),
        draft: z.boolean(),
        ciStatus: z.enum(["none", "pending", "success", "failure"]),
        /** Someone pushed to the branch: the head isn't the commit the agent's change made. */
        headChanged: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type FixChangeView = z.infer<typeof FixChangeViewSchema>;

/**
 * GET /findings/:id/fix: the latest plan_fix run of a finding, its plan once it has one, and the
 * run that carries the plan out once it is approved. Every text is untrusted.
 */
export const FindingFixResponseSchema = z
  .object({
    planRun: z.object({ id: z.string(), status: RunStatusSchema }).strict().nullable(),
    plan: z
      .object({
        status: FixPlanStatusSchema,
        summary: z.string(),
        text: z.string(),
        files: z.array(z.string()),
        createdAt: z.string(),
      })
      .strict()
      .nullable(),
    implementRun: z.object({ id: z.string(), status: RunStatusSchema }).strict().nullable(),
    change: FixChangeViewSchema.nullable(),
  })
  .strict();
export type FindingFixResponse = z.infer<typeof FindingFixResponseSchema>;

/** GET /runs/:id/fix, for a plan_fix or an implement_fix run. Every text is untrusted. */
export const RunFixResponseSchema = z
  .object({
    findingId: z.string(),
    /** The plan_fix run: this run, or the one that this implement_fix run carries out. */
    planRunId: z.string(),
    /** Null until the plan_fix job has succeeded. */
    plan: z
      .object({
        status: FixPlanStatusSchema,
        summary: z.string(),
        text: z.string(),
        files: z.array(z.string()),
        createdAt: z.string(),
      })
      .strict()
      .nullable(),
    /** Set once the plan is approved. */
    implementRunId: z.string().nullable(),
    change: FixChangeViewSchema.nullable(),
  })
  .strict();
export type RunFixResponse = z.infer<typeof RunFixResponseSchema>;
