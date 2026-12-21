import type { FixChangeView } from "@agent-console/shared";
import { UntrustedText } from "@/components/untrusted-text";
import { formatDateTime } from "@/lib/format";

/** A plan the way an approver reads it. Everything in it is untrusted text. */
export function PlanText({
  plan,
}: Readonly<{
  plan: { summary: string; text: string; files: readonly string[]; createdAt: string };
}>) {
  return (
    <div className="mb-3">
      <p className="text-xs text-muted-foreground">
        {formatDateTime(plan.createdAt)} · An AI&apos;s plan: read it before you rely on it.
      </p>
      <p className="mt-1 font-medium">
        <UntrustedText text={plan.summary} />
      </p>
      <p className="mt-1">
        <UntrustedText text={plan.text} />
      </p>
      {plan.files.length > 0 && (
        <>
          <p className="mt-2 text-xs text-muted-foreground">
            Files it expects to change (a hint: the fix may change others, and the pull request
            flags them)
          </p>
          <ul className="font-mono text-xs">
            {plan.files.map((file, index) => (
              <li key={`${index}:${file}`}>
                <UntrustedText text={file} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const CI = {
  none: "No CI result yet",
  pending: "CI is running",
  success: "CI passed",
  failure: "CI failed",
} as const;

const PUBLISH_ERRORS = {
  branch_exists: "A branch with that name exists already.",
  github_refused: "GitHub refused the change.",
  not_approved: "The plan wasn't approved for this run.",
  draft_unsupported: "The repository's plan doesn't allow draft pull requests.",
} as const;

/**
 * What the agent's change is, and where its pull request stands. The files are the sandbox's, the
 * link is a github.com pull request (the schema allows no other), and nothing here merges.
 */
export function ChangeCard({ change }: Readonly<{ change: FixChangeView }>) {
  const { pullRequest: pull } = change;
  return (
    <div className="mt-3 rounded-md border bg-background/60 p-3">
      <p className="text-xs text-muted-foreground">What the agent changed</p>
      <p className="mt-1">
        <UntrustedText text={change.summary} />
      </p>
      <ul className="mt-2 font-mono text-xs">
        {change.files.map((file, index) => (
          <li key={`${index}:${file.path}`}>
            {file.action} <UntrustedText text={file.path} />
            {file.action !== "delete" && ` (${file.bytes} bytes)`}
            {file.unlisted && (
              <strong className="ml-2 font-sans text-destructive">not in the approved plan</strong>
            )}
          </li>
        ))}
      </ul>
      {change.publishError && !pull && (
        <p role="status" className="mt-2 text-sm text-destructive">
          No pull request was opened: {PUBLISH_ERRORS[change.publishError]}
        </p>
      )}
      {change.publishError && pull && (
        <p role="status" className="mt-2 text-sm text-destructive">
          Publishing was given up ({PUBLISH_ERRORS[change.publishError]}), but GitHub has pull
          request #{pull.number}: review it, or close it on GitHub.
        </p>
      )}
      {!change.publishError && !pull && <p role="status">Opening the pull request…</p>}
      {pull && (
        <div className="mt-2 text-sm">
          <a
            className="underline underline-offset-4"
            href={pull.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Pull request #{pull.number} on GitHub
          </a>
          <span className="ml-2 text-muted-foreground">
            {pull.state}
            {pull.state === "open" && pull.draft && ", draft"} · {CI[pull.ciStatus]}
          </span>
          {pull.headChanged && (
            <p role="status" className="mt-1 text-destructive">
              Someone pushed to the branch after the agent: what GitHub shows isn&apos;t only the
              agent&apos;s change.
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            A person reviews it and merges it on GitHub. This app never merges.
          </p>
        </div>
      )}
    </div>
  );
}
