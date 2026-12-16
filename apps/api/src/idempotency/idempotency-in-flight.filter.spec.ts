import type { ArgumentsHost } from "@nestjs/common";
import type { HttpAdapterHost } from "@nestjs/core";
import { IdempotencyInFlightFilter } from "./idempotency-in-flight.filter";
import { IdempotencyInFlightException } from "./idempotency.errors";

describe("IdempotencyInFlightFilter", () => {
  function run(headersSent: boolean) {
    const adapter = {
      setHeader: jest.fn(),
      reply: jest.fn(),
      end: jest.fn(),
      isHeadersSent: jest.fn(() => headersSent),
    };
    const response = { marker: "response" };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    new IdempotencyInFlightFilter({ httpAdapter: adapter } as unknown as HttpAdapterHost).catch(
      new IdempotencyInFlightException(),
      host,
    );
    return { adapter, response };
  }

  it("answers 409 with Retry-After", () => {
    const { adapter, response } = run(false);
    expect(adapter.setHeader).toHaveBeenCalledWith(response, "Retry-After", "2");
    expect(adapter.reply).toHaveBeenCalledWith(
      response,
      expect.objectContaining({ statusCode: 409, code: "idempotency_in_flight" }),
      409,
    );
  });

  it("only ends a response that is already under way", () => {
    const { adapter, response } = run(true);
    expect(adapter.end).toHaveBeenCalledWith(response);
    expect(adapter.reply).not.toHaveBeenCalled();
  });
});
