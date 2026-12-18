import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { SandboxArguments } from "./arguments.js";

// How `claude` runs inside the sandbox (docs/plans/phase-3.md, "How `claude -p` runs"). Every
// value comes from the image or the broker's checked numbers: nothing from the worker or the
// repository becomes an argument.

export const KIT = {
  systemPrompt: "/opt/kit/system-prompt.md",
  agents: "/opt/kit/agents.json",
  tasks: { security_review: "/opt/kit/security-review.md" },
} as const;

/** An empty directory outside the repository, so no project configuration is found. */
export const AGENT_HOME = "/work/empty";

/** Read-only tools and the subagent tool. Never Bash, Edit, Write or a web tool. */
export const TOOLS = ["Read", "Grep", "Glob", "Agent"] as const;

export function claudeArguments(
  args: SandboxArguments,
  prompt: string,
  repository: string,
): string[] {
  const tools = TOOLS.join(",");
  return [
    "-p",
    prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(args.maxTurns),
    "--max-budget-usd",
    String(args.maxBudgetUsd),
    "--tools",
    tools,
    "--allowedTools",
    tools,
    "--permission-mode",
    "dontAsk",
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--agents",
    KIT.agents,
    "--append-system-prompt-file",
    KIT.systemPrompt,
    "--add-dir",
    repository,
    "--no-session-persistence",
  ];
}

/** Only these reach `claude`: the image's settings and the job's gateway credential. */
const PASSED_ENV = [
  "PATH",
  "HOME",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "DISABLE_AUTOUPDATER",
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
] as const;

export function agentEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const key of PASSED_ENV) {
    const value = env[key];
    if (value !== undefined) passed[key] = value;
  }
  return passed;
}

/**
 * Runs `claude` without a shell and passes its stdout on as it comes: the stream-json lines, which
 * the worker validates. Its stderr isn't passed on: it can echo repository content.
 */
export async function runAgent(
  args: SandboxArguments,
  repository: string,
  stdout: NodeJS.WritableStream,
): Promise<number> {
  const prompt = await readFile(KIT.tasks[args.type], "utf8");
  const child = spawn("claude", claudeArguments(args, prompt, repository), {
    cwd: AGENT_HOME,
    env: agentEnv(process.env),
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.stdout.pipe(stdout, { end: false });
  return new Promise((resolve) => {
    child.once("error", () => resolve(127));
    child.once("close", (code) => resolve(code ?? 1));
  });
}
