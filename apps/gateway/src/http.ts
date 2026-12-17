import type { IncomingMessage, ServerResponse } from "node:http";

/** A refusal that is safe to send. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    ...headers,
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN_LIST = 0x5b;
const OPEN_OBJECT = 0x7b;

/** At least the number of values in a JSON text, without parsing it. */
export function countJsonValues(json: Uint8Array): number {
  let values = 1;
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const byte = json[i];
    if (inString) {
      if (byte === BACKSLASH) i++;
      else if (byte === QUOTE) inString = false;
    } else if (byte === QUOTE) inString = true;
    else if (byte === COMMA || byte === OPEN_LIST || byte === OPEN_OBJECT) values++;
  }
  return values;
}

export interface JsonLimits {
  maxBytes: number;
  maxValues: number;
}

/**
 * Both limits hold before anything is parsed. Bytes are counted while reading: a Content-Length
 * can lie, or be missing.
 */
export async function readJson(
  req: IncomingMessage,
  { maxBytes, maxValues }: JsonLimits,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new HttpError(413, "The request body is too large", { Connection: "close" });
    }
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (countJsonValues(bytes) > maxValues) {
    throw new HttpError(400, "The request body has too many values");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "The request body is not valid JSON");
  }
}
