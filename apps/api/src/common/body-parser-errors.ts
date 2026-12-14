/** The fields of a body-parser (raw-body / http-errors) error that are safe to read. */
interface BodyParserError {
  type?: unknown;
  status?: unknown;
}

interface ErrorResponse {
  status(code: number): ErrorResponse;
  json(body: unknown): unknown;
}

const MESSAGES: Record<number, string> = {
  400: "Malformed request body",
  413: "Request body too large",
  415: "Unsupported request body encoding",
};

/**
 * Express error middleware, registered right after the JSON body parser. body-parser errors
 * keep V8's JSON.parse message, which quotes part of the input (for example the end of a
 * password just before a syntax error). Answer with a fixed message instead, and don't log.
 * Anything that isn't a body-parser client error goes on to the next handler unchanged.
 */
export function bodyParserErrorHandler(
  err: unknown,
  _req: unknown,
  res: ErrorResponse,
  next: (err?: unknown) => void,
): void {
  const { type, status } = (err ?? {}) as BodyParserError;
  if (typeof type === "string" && typeof status === "number" && status >= 400 && status < 500) {
    res.status(status).json({ statusCode: status, message: MESSAGES[status] ?? "Bad request" });
    return;
  }
  next(err);
}
