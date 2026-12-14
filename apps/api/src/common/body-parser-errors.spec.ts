import { bodyParserErrorHandler } from "./body-parser-errors";

function run(err: unknown) {
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) {
      sent.status = code;
      return res;
    },
    json(body: unknown) {
      sent.body = body;
      return res;
    },
  };
  const next = jest.fn();
  bodyParserErrorHandler(err, {}, res, next);
  return { sent, next };
}

describe("bodyParserErrorHandler", () => {
  it("replaces a JSON parse error's message, which quotes the input", () => {
    const err = Object.assign(new SyntaxError(`Unexpected token 'y', ..."canary","x":y}"`), {
      type: "entity.parse.failed",
      status: 400,
    });
    const { sent, next } = run(err);
    expect(sent).toEqual({
      status: 400,
      body: { statusCode: 400, message: "Malformed request body" },
    });
    expect(JSON.stringify(sent)).not.toContain("canary");
    expect(next).not.toHaveBeenCalled();
  });

  it("keeps the status for other body-parser client errors", () => {
    expect(run({ type: "entity.too.large", status: 413 }).sent.status).toBe(413);
    expect(run({ type: "charset.unsupported", status: 415 }).sent.status).toBe(415);
  });

  it("passes anything else on", () => {
    const other = new Error("boom");
    const { sent, next } = run(other);
    expect(next).toHaveBeenCalledWith(other);
    expect(sent.status).toBeUndefined();
    expect(run({ type: "stream.encoding.set", status: 500 }).next).toHaveBeenCalled();
  });
});
