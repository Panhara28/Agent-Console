import { z } from "zod";
import { type ChangeFile, ChangeFilesSchema } from "@agent-console/shared";
import { IdSchema, RefSchema } from "./events/fields";
import { FIX_BRANCH_PREFIX } from "./write-allowlist";

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * Text the API composes. Defense in depth: it refuses direction and control characters, and the
 * markers that skip CI or close issues, which would let agent text change what the PR triggers.
 */
/** Controls, direction and zero-width characters, and line separators. Tab and line breaks are fine. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const SKIPS_CI = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks:/i;

const serverText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((text) => !HIDDEN.test(text.replace(/[\t\n\r]/g, "")), {
      message: "Contains hidden characters",
    })
    .refine((text) => !SKIPS_CI.test(text), { message: "Contains a marker that skips CI" });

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
