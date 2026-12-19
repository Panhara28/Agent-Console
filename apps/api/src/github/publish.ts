import { z } from "zod";
import { type ChangeFile, ChangeSetSchema } from "@agent-console/shared";
import { IdSchema, RefSchema } from "./events/fields";
import { FIX_BRANCH_PREFIX } from "./write-allowlist";

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/** What the API asks GitHub to publish. Checked again here: this is the last stop before GitHub. */
export const PublishInputSchema = z
  .object({
    installationId: z.number().int().positive(),
    repositoryId: IdSchema,
    owner: z.string().min(1).max(100),
    name: z.string().min(1).max(100),
    /** The reviewed commit. The change is built on it, never on the branch's head. */
    baseSha: Sha,
    branch: z.string().regex(new RegExp(`^${FIX_BRANCH_PREFIX}fix-[A-Za-z0-9_-]{1,64}$`)),
    files: ChangeSetSchema.shape.files,
    commitMessage: z.string().min(1).max(500),
    title: z.string().min(1).max(256),
    body: z.string().max(10_000),
  })
  .strict();
export type PublishInput = z.infer<typeof PublishInputSchema> & { files: ChangeFile[] };

export interface PublishedChange {
  branch: string;
  commitSha: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
}

export const CommitSchema = z.object({ sha: Sha, tree: z.object({ sha: Sha }) });
export const TreeSchema = z.object({
  sha: Sha,
  truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: Sha })),
});
export const ShaOnlySchema = z.object({ sha: Sha });
export const RefCreatedSchema = z.object({
  ref: z.string(),
  object: z.object({ sha: Sha }),
});
export const PullSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url().startsWith("https://github.com/"),
  draft: z.boolean(),
  head: z.object({ ref: RefSchema }),
});
