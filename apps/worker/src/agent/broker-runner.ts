import {
  type BrokerLine,
  encodeSandboxInput,
  MAX_CHANGE_FILES,
  type JobUsage,
  SandboxSourceMessageSchema,
} from "@agent-console/shared";
import {
  type AgentEvent,
  type AgentRequest,
  type AgentResult,
  type AgentRunner,
  NO_USAGE,
} from "./agent-runner.js";
import { assembleChange } from "./change-lines.js";
import { BrokerError, type BrokerClient } from "./broker-client.js";
import { readClaudeStream } from "./claude-stream.js";

/**
 * Runs the agent in a sandbox through the broker. The sandbox's first line is its source check;
 * the CLI's stream-json lines follow. The cost is the gateway's count, from the broker.
 */
export class BrokerRunner implements AgentRunner {
  constructor(private readonly broker: BrokerClient) {}

  ready(): Promise<boolean> {
    return this.broker.slotFree();
  }

  async *run(request: AgentRequest): AsyncGenerator<AgentEvent, AgentResult, void> {
    const { jobId, type, finding, plan, limits, source, signal } = request;
    const input = encodeSandboxInput(
      {
        commitSha: source.commitSha,
        entries: [...source.entries],
        ...(finding === undefined ? {} : { finding }),
        ...(plan === undefined ? {} : { plan }),
      },
      source.tarball,
    );
    const broker = this.broker.run(jobId, { type, ...limits }, input, signal);
    let gateway: JobUsage = NO_USAGE;
    let end: Extract<BrokerLine, { t: "end" }> | undefined;

    // Until the source check: nothing else may come first. Not `for await` with `break`, which
    // would close the broker's stream, and with it the job.
    let first: string | undefined;
    while (first === undefined && !end) {
      const step = await broker.next();
      if (step.done) break;
      const line = step.value;
      if (line.t === "usage") gateway = line.usage;
      else if (line.t === "end") end = line;
      else first = line.line;
    }
    if (first === undefined) {
      return {
        outcome: "failed",
        detail: "The sandbox ended before it checked the source",
        usage: finalUsage(NO_USAGE, end),
      };
    }
    const message = parseMessage(first);
    if (message === null) {
      throw new BrokerError("The sandbox's first line isn't its source check");
    }
    if (message.type === "archive_rejected") {
      await drain(broker, (line) => (end = line));
      return {
        outcome: "failed",
        detail: `The sandbox refused the archive: ${message.reason}`,
        usage: finalUsage(NO_USAGE, end),
      };
    }
    if (!message.check.ok) {
      await drain(broker, (line) => (end = line));
      return { outcome: "source_rejected", check: message.check };
    }
    yield { type: "source_checked", check: message.check };

    // The sandbox's own lines come after the CLI's last one (apps/sandbox implement.ts). They are
    // taken only for an implement_fix job, only after the CLI's `result` line, and from the first
    // of them on every line is theirs: one that isn't, or one early, is a broken sandbox.
    const changeLines: string[] = [];
    let seenResult = false;
    let broken = false;
    async function* agentOutput(): AsyncGenerator<Uint8Array> {
      const encoder = new TextEncoder();
      for await (const line of broker) {
        if (line.t === "usage") gateway = line.usage;
        else if (line.t === "end") end = line;
        else if (changeLines.length > 0 || line.line.startsWith(CHANGE_PREFIX)) {
          if (!seenResult || type !== "implement_fix" || !line.line.startsWith(CHANGE_PREFIX)) {
            broken = true;
          } else if (changeLines.length <= MAX_CHANGE_LINES) {
            changeLines.push(line.line);
          } else {
            broken = true;
          }
        } else {
          if (line.line.startsWith(RESULT_PREFIX)) seenResult = true;
          yield encoder.encode(`${line.line}\n`);
        }
      }
    }
    const stream = readClaudeStream(agentOutput());
    let result: AgentResult;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        result = step.value;
        break;
      }
      const event = step.value;
      yield event.type === "usage" ? { type: "usage", usage: larger(event.usage, gateway) } : event;
    }
    if (result.outcome === "source_rejected") return result;
    if (!end) {
      // The agent's output broke its format and the stream was closed, which ends the job: its
      // cost can't be final.
      if (result.outcome === "failed") {
        return { ...result, usage: finalUsage(larger(result.usage, gateway), undefined) };
      }
      throw new BrokerError("The broker's answer has no end");
    }
    const usage = finalUsage(larger(result.usage, gateway), end);
    if (end.reason === "time_limit") {
      return { outcome: "failed", detail: "The sandbox reached its time limit", usage };
    }
    if (broken) {
      return { outcome: "failed", detail: "The sandbox's output broke its format", usage };
    }
    if (result.outcome === "completed" && end.exitCode !== 0) {
      // The CLI reports an API error as a successful result with exit code 1.
      return {
        outcome: "failed",
        detail: `The agent exited with code ${end.exitCode ?? "none"}`,
        usage,
      };
    }
    if (result.outcome === "completed" && type === "implement_fix") {
      // Only a clean exit, so a sandbox that was cut short can't have its half-written lines taken.
      const change =
        end.reason === "exited" && end.exitCode === 0 ? assembleChange(changeLines) : null;
      if (change === null) {
        return { outcome: "failed", detail: "The sandbox gave no valid change", usage };
      }
      return { ...result, usage, change };
    }
    return { ...result, usage };
  }
}

/** How the sandbox's lines begin: it writes them from objects whose first key is `type`. */
const CHANGE_PREFIX = '{"type":"change_';
const RESULT_PREFIX = '{"type":"result"';
/** One for each file and the end line: more can't be a change set. */
const MAX_CHANGE_LINES = MAX_CHANGE_FILES + 1;

function parseMessage(line: string) {
  try {
    const parsed = SandboxSourceMessageSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function drain(
  broker: AsyncGenerator<BrokerLine, void, void>,
  onEnd: (line: Extract<BrokerLine, { t: "end" }>) => void,
): Promise<void> {
  for await (const line of broker) if (line.t === "end") onEnd(line);
}

function larger(a: JobUsage, b: JobUsage): JobUsage {
  return {
    turns: Math.max(a.turns, b.turns),
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    costUsd: Math.max(a.costUsd, b.costUsd),
  };
}

/**
 * The gateway's count is the cost. Only a known count is final; an unknown one is the broker's
 * whole cap. Without an end line, the cost so far isn't final either.
 */
function finalUsage(usage: JobUsage, end: Extract<BrokerLine, { t: "end" }> | undefined): JobUsage {
  if (!end) return { ...usage, costFinal: false };
  const counted = larger(usage, end.usage);
  return end.usageKnown
    ? { ...counted, costUsd: end.usage.costUsd, costFinal: true }
    : { ...counted, costFinal: false };
}
