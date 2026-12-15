import { type ArgumentsHost, HttpStatus, Logger } from "@nestjs/common";
import { BaseExceptionFilter, type HttpAdapterHost } from "@nestjs/core";
import { Prisma } from "../generated/prisma/client";
import {
  DATABASE_BUSY_BODY,
  DATABASE_BUSY_RETRY_AFTER_SECONDS,
  DatabaseBusyFilter,
} from "./database-busy.filter";

function prismaError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError(
    "Raw query failed. SELECT secret-sql WHERE email = 'canary@example.test'",
    { code, clientVersion: "test", ...(meta ? { meta } : {}) },
  );
}
const mysql = (code: string) => ({
  driverAdapterError: { name: "DriverAdapterError", cause: { originalCode: code } },
});

function setup(type: "http" | "rpc" = "http") {
  const adapter = {
    setHeader: jest.fn(),
    reply: jest.fn(),
    end: jest.fn(),
    isHeadersSent: jest.fn(() => false),
  };
  const filter = new DatabaseBusyFilter({ httpAdapter: adapter } as unknown as HttpAdapterHost);
  const response = { marker: "response" };
  const request = {
    method: "POST",
    url: "/users/0190aaaa-0000-7000-8000-000000000001/enable?token=canary-token",
    route: { path: "/users/:id/enable" },
    headers: { cookie: "__Host-ac_at=canary-cookie" },
    body: { password: "canary-password" },
  };
  const host = {
    getType: () => type,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ArgumentsHost;
  return { adapter, filter, host, response };
}

describe("DatabaseBusyFilter", () => {
  let warn: jest.SpyInstance;
  let delegated: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    delegated = jest
      .spyOn(BaseExceptionFilter.prototype, "catch")
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [
      "a lock wait timeout in a raw query",
      prismaError("P2010", mysql("1205")),
      "lock_wait_timeout",
    ],
    [
      "a lock wait timeout in a model query",
      prismaError("P2039", mysql("1205")),
      "lock_wait_timeout",
    ],
    ["an expired transaction", prismaError("P2028", { timeout: 5000 }), "transaction_expired"],
    ["no connection within maxWait", prismaError("P2028"), "transaction_expired"],
    [
      "a deadlock still failing after retries",
      prismaError("P2010", mysql("1213")),
      "write_conflict",
    ],
    ["a write conflict still failing after retries", prismaError("P2034"), "write_conflict"],
  ])("answers %s with 503 and Retry-After", (_label, err, reason) => {
    const { adapter, filter, host, response } = setup();
    filter.catch(err, host);
    expect(adapter.setHeader).toHaveBeenCalledWith(
      response,
      "Retry-After",
      String(DATABASE_BUSY_RETRY_AFTER_SECONDS),
    );
    expect(adapter.reply).toHaveBeenCalledWith(
      response,
      DATABASE_BUSY_BODY,
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    expect(delegated).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual([`503 ${reason} (${err.code}) on POST /users/:id/enable`]);
  });

  it("logs only the method, route template and code: no SQL, message, ids, query, body or cookies", () => {
    const { filter, host } = setup();
    filter.catch(prismaError("P2010", mysql("1205")), host);
    const logged = JSON.stringify(warn.mock.calls);
    for (const leak of [
      "secret-sql",
      "canary",
      "0190aaaa",
      "token",
      "Raw query failed",
      "__Host-",
    ]) {
      expect(logged).not.toContain(leak);
    }
  });

  it.each([
    ["a unique violation (P2002)", prismaError("P2002")],
    ["record not found (P2025)", prismaError("P2025")],
    ["another MySQL error in a raw query", prismaError("P2010", mysql("1146"))],
  ])("passes %s to Nest's default handler unchanged", (_label, err) => {
    const { adapter, filter, host } = setup();
    filter.catch(err, host);
    expect(delegated).toHaveBeenCalledWith(err, host);
    expect(adapter.reply).not.toHaveBeenCalled();
    expect(adapter.setHeader).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("ends a response whose headers were already sent instead of writing a 503", () => {
    const { adapter, filter, host, response } = setup();
    adapter.isHeadersSent.mockReturnValue(true);
    filter.catch(prismaError("P2010", mysql("1205")), host);
    expect(adapter.end).toHaveBeenCalledWith(response);
    expect(adapter.setHeader).not.toHaveBeenCalled();
    expect(adapter.reply).not.toHaveBeenCalled();
  });

  it("only answers HTTP requests itself", () => {
    const { adapter, filter, host } = setup("rpc");
    const err = prismaError("P2010", mysql("1205"));
    filter.catch(err, host);
    expect(delegated).toHaveBeenCalledWith(err, host);
    expect(adapter.reply).not.toHaveBeenCalled();
  });
});
