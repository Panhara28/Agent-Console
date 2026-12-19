import { z } from "zod";
import { type ChangeFile, ChangeFilesSchema } from "@agent-console/shared";
import { IdSchema, RefSchema } from "./events/fields";
import { FIX_BRANCH_PREFIX } from "./write-allowlist";

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * Text the API composes. Defense in depth: it refuses direction and control characters, and the
 * markers that skip CI or close issues, which would let agent text change what the PR triggers.
 */
const serverText = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex -- the point is to refuse them
    .refine(
      (text) =>
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u.test(
          text,
        ),
      {
        message: "Contains hidden characters",
      },
    )
    .refine(
      (text) => !/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks:/i.test(text),
      {
        message: "Contains a marker that skips CI",
      },
    );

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
    files: ChangeFilesSchema,
    commitMessage: serverText(500).min(1),
    title: serverText(256).min(1),
    body: serverText(10_000),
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
