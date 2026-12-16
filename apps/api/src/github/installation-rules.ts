/**
 * What the GitHub App may do: BUILD_PROMPT.md section 5.4, exactly. Changing this list changes
 * the App's permissions, which needs approval.
 */
export const APP_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  actions: "read",
  checks: "read",
  contents: "write",
  deployments: "read",
  issues: "write",
  metadata: "read",
  pull_requests: "write",
};

/** The webhook events the API handles (see WEBHOOK_EVENTS). */
export const APP_EVENTS = ["check_suite", "deployment_status", "pull_request", "workflow_run"];

/**
 * Why an installation may not be connected; empty when it may. Permissions must match exactly:
 * too few breaks features, and too many (or a higher level) is power the agent must never have.
 * Extra events are harmless: they are ignored.
 */
export function installationProblems(installation: {
  permissions: Readonly<Record<string, string>>;
  events: readonly string[];
}): string[] {
  const granted = new Map(Object.entries(installation.permissions));
  const expected = new Map<string, string>(Object.entries(APP_PERMISSIONS));
  const problems: string[] = [];
  for (const [name, level] of expected) {
    const actual = granted.get(name);
    if (actual !== level) problems.push(`${name} must be ${level}, not ${actual ?? "missing"}`);
  }
  for (const [name, level] of granted) {
    if (!expected.has(name)) problems.push(`${name} (${level}) must be removed`);
  }
  for (const event of APP_EVENTS) {
    if (!installation.events.includes(event)) problems.push(`event ${event} is not subscribed`);
  }
  return problems;
}
