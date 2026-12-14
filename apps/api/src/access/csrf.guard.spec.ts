import {
  ForbiddenException,
  UnsupportedMediaTypeException,
  type ExecutionContext,
} from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import { loadEnv } from "../config/env";
import { CsrfGuard } from "./csrf.guard";

const config = loadEnv({
  DATABASE_URL: "mysql://u:p@127.0.0.1:1/x",
  WEB_ORIGIN: "https://console.example.com,http://localhost:3000",
  REDIS_URL: "redis://127.0.0.1:1",
});

function check(method: string, headers: Record<string, string>, skip = false): boolean {
  const reflector = { getAllAndOverride: () => skip } as unknown as Reflector;
  const guard = new CsrfGuard(reflector, config);
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => ({ method, headers }) }),
  } as unknown as ExecutionContext;
  return guard.canActivate(context);
}

const ok = {
  origin: "https://console.example.com",
  "content-type": "application/json; charset=utf-8",
};

describe("CsrfGuard", () => {
  it.each(["GET", "HEAD", "OPTIONS"])("lets safe method %s through", (method) => {
    expect(check(method, {})).toBe(true);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "allows %s from an allowed origin with JSON",
    (method) => {
      expect(check(method, ok)).toBe(true);
    },
  );

  it.each([
    [{ "content-type": "application/json" }],
    [{ ...ok, origin: "https://evil.example.com" }],
    [{ ...ok, origin: "https://console.example.com.evil.com" }],
    [{ ...ok, origin: "null" }],
    [{ ...ok, origin: "https://console.example.com/" }],
  ])("refuses origin in %p with 403", (headers) => {
    expect(() => check("POST", headers)).toThrow(ForbiddenException);
  });

  it.each([
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "text/plain",
    "",
  ])("refuses content type %p with 415", (contentType) => {
    expect(() => check("POST", { ...ok, "content-type": contentType })).toThrow(
      UnsupportedMediaTypeException,
    );
  });

  it("skips routes marked @SkipCsrf", () => {
    expect(check("POST", {}, true)).toBe(true);
  });
});
