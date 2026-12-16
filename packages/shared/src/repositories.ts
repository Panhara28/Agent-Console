import { z } from "zod";
import { IdSchema } from "./ids";

/** Path parameter for /repositories/:id. Our own uuid v7, never GitHub's numeric id. */
export const RepositoryIdParamSchema = IdSchema;

/**
 * Which GitHub repository to connect. The characters are GitHub's own, so neither value can
 * change the path of an API call. The installation is looked up by the API, never sent here.
 */
export const ConnectRepositoryRequestSchema = z
  .object({
    owner: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, "must be a GitHub user or organization name"),
    name: z
      .string()
      .regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/, "must be a GitHub repository name"),
  })
  .strict();
export type ConnectRepositoryRequest = z.infer<typeof ConnectRepositoryRequestSchema>;

/** `code` of the 404 when the GitHub App isn't installed, or the repository was renamed or doesn't exist. */
export const GITHUB_APP_NOT_INSTALLED = "github_app_not_installed";

export const GitHubAppNotInstalledErrorSchema = z
  .object({
    statusCode: z.literal(404),
    error: z.literal("Not Found"),
    message: z.string(),
    code: z.literal(GITHUB_APP_NOT_INSTALLED),
    /** Where an owner of the repository installs the App. */
    installUrl: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
  })
  .strict();
export type GitHubAppNotInstalledError = z.infer<typeof GitHubAppNotInstalledErrorSchema>;

export const RepositorySummarySchema = z
  .object({
    id: z.string(),
    owner: z.string(),
    name: z.string(),
    defaultBranch: z.string(),
    disabledAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict();
export type RepositorySummary = z.infer<typeof RepositorySummarySchema>;

export const REPOSITORY_STATUSES = ["active", "disabled"] as const;

/** Oldest first (uuid v7 order), paged by an exclusive id cursor. */
export const RepositoryListQuerySchema = z
  .object({
    cursor: IdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    status: z.enum(REPOSITORY_STATUSES).optional(),
  })
  .strict();
export type RepositoryListQuery = z.infer<typeof RepositoryListQuerySchema>;

export const RepositoryPageSchema = z
  .object({ items: z.array(RepositorySummarySchema), nextCursor: z.string().nullable() })
  .strict();
export type RepositoryPage = z.infer<typeof RepositoryPageSchema>;

export const PullRequestStateSchema = z.enum(["open", "closed", "merged"]);

/** CI result of a pull request's head commit. `none`: nothing has reported on that commit. */
export const CiStatusSchema = z.enum(["none", "pending", "success", "failure"]);
export type CiStatus = z.infer<typeof CiStatusSchema>;

/** Highest number first, paged by an exclusive pull request number. */
export const PullRequestListQuerySchema = z
  .object({
    cursor: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    state: PullRequestStateSchema.optional(),
  })
  .strict();
export type PullRequestListQuery = z.infer<typeof PullRequestListQuerySchema>;

/** Title and branch names are untrusted text from GitHub: render them escaped. */
export const PullRequestSummarySchema = z
  .object({
    number: z.number().int(),
    title: z.string(),
    state: PullRequestStateSchema,
    draft: z.boolean(),
    headRef: z.string(),
    headSha: z.string(),
    baseRef: z.string(),
    /** The head branch is in another repository, or in one that was deleted. */
    fromFork: z.boolean(),
    ciStatus: CiStatusSchema,
    /** GitHub's updated_at of the last event applied. */
    updatedAt: z.string(),
  })
  .strict();
export type PullRequestSummary = z.infer<typeof PullRequestSummarySchema>;

export const PullRequestPageSchema = z
  .object({
    items: z.array(PullRequestSummarySchema),
    nextCursor: z.number().int().nullable(),
  })
  .strict();
export type PullRequestPage = z.infer<typeof PullRequestPageSchema>;
