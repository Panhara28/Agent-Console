"use client";

import { type Finding, isApproverRole } from "@agent-console/shared";
import { useState, type ReactNode } from "react";
import { useUser } from "@/components/auth/auth-gate";
import { ExplainPanel } from "@/components/findings/explain-panel";
import { FixPanel } from "@/components/findings/fix-panel";
import { IgnoreForm } from "@/components/findings/ignore-form";
import { SeverityBadge } from "@/components/severity-badge";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { UntrustedText } from "@/components/untrusted-text";

function Part({ label, text }: Readonly<{ label: string; text: string }>) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>
        <UntrustedText text={text} />
      </dd>
    </div>
  );
}

/** One finding with its actions. All of its text is untrusted. */
export function FindingCard({
  finding,
  context,
}: Readonly<{ finding: Finding; context?: ReactNode }>) {
  const { role } = useUser();
  const [ignoring, setIgnoring] = useState(false);
  const [fixing, setFixing] = useState(false);
  // Kept mounted once opened, like the explanation, so a start that may not have arrived keeps its key.
  const [fixOpened, setFixOpened] = useState(false);
  const [explaining, setExplaining] = useState(false);
  // Kept mounted once opened, so a start that may not have arrived keeps its Idempotency-Key.
  const [explainOpened, setExplainOpened] = useState(false);
  const open = finding.status === "open";

  return (
    <article className="overflow-hidden rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <SeverityBadge severity={finding.severity} />
        <h3 className="font-medium">
          <UntrustedText text={finding.title} />
        </h3>
        <span className="ml-auto">
          <StatusBadge status={finding.status} />
        </span>
      </div>
      <p className="mt-1 font-mono text-xs text-muted-foreground">
        <UntrustedText text={finding.file} />
        {finding.line !== null && `:${finding.line}`}
        {" · "}
        <UntrustedText text={finding.category} />
      </p>
      {context && <p className="mt-1 text-xs text-muted-foreground">{context}</p>}
      <dl className="mt-2 grid gap-2">
        <Part label="How it could be exploited" text={finding.exploitScenario} />
        <Part label="Suggested fix" text={finding.fix} />
      </dl>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-expanded={fixing}
          onClick={() => {
            setFixing((shown) => !shown);
            setFixOpened(true);
          }}
        >
          Fix it
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-expanded={explaining}
          onClick={() => {
            setExplaining((shown) => !shown);
            setExplainOpened(true);
          }}
        >
          Explain
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!open || !isApproverRole(role) || ignoring}
          onClick={() => setIgnoring(true)}
        >
          Ignore
        </Button>
        {!isApproverRole(role) && (
          <span className="text-xs text-muted-foreground">
            Only approvers and admins can ignore.
          </span>
        )}
      </div>
      {fixOpened && (
        <div hidden={!fixing}>
          <FixPanel findingId={finding.id} />
        </div>
      )}
      {explainOpened && (
        <div hidden={!explaining}>
          <ExplainPanel findingId={finding.id} />
        </div>
      )}
      {ignoring && open && <IgnoreForm findingId={finding.id} onClose={() => setIgnoring(false)} />}
    </article>
  );
}
