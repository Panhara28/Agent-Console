export type LogLevel = "info" | "warn" | "error";
/** Values that are safe to log: our own ids, codes and counts. Never a token, a URL or agent text. */
export type LogFields = Record<string, string | number | boolean>;
export type Log = (level: LogLevel, msg: string, fields?: LogFields) => void;

/** One JSON object per line on stdout. */
export const logToStdout: Log = (level, msg, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ level, msg, ...fields })}\n`);
};
