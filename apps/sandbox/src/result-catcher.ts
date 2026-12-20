// Watches the CLI's stdout for its last `result` line while the same bytes go on to the worker. The
// CLI's lines can hold a whole file the agent read, so a line is kept only up to a limit: a longer
// one can't be the answer of a change, and is dropped without being kept in memory.

/** The broker ends a job whose sandbox writes a longer line, so a longer one is never the answer. */
export const MAX_RESULT_LINE_BYTES = 1024 * 1024;

export interface CliResult {
  success: boolean;
  /** The agent's final text. */
  answer?: string;
}

const MARK = Buffer.from('"type":"result"');
const NEWLINE = 0x0a;

export class ResultCatcher {
  private chunks: Buffer[] = [];
  private length = 0;
  private dropping = false;
  private last: CliResult | undefined;

  push(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(NEWLINE, start);
      if (end < 0) {
        this.add(chunk.subarray(start));
        return;
      }
      this.add(chunk.subarray(start, end));
      this.endLine();
      start = end + 1;
    }
  }

  /** The last result line, once the output has ended. */
  finish(): CliResult | undefined {
    this.endLine();
    return this.last;
  }

  private add(part: Buffer): void {
    if (this.dropping || part.length === 0) return;
    this.length += part.length;
    if (this.length > MAX_RESULT_LINE_BYTES) {
      this.dropping = true;
      this.chunks = [];
      return;
    }
    this.chunks.push(part);
  }

  private endLine(): void {
    const line = Buffer.concat(this.chunks);
    const dropped = this.dropping;
    this.chunks = [];
    this.length = 0;
    this.dropping = false;
    if (dropped || !line.includes(MARK)) return;
    let value: unknown;
    try {
      value = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const { type, subtype, is_error: isError, result } = value as Record<string, unknown>;
    if (type !== "result") return;
    const success = subtype === "success" && isError === false && typeof result === "string";
    this.last = success ? { success, answer: result } : { success: false };
  }
}
