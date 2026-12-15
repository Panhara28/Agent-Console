import { ForbiddenException, UnauthorizedException, type ExecutionContext } from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import type { HttpRequest, RequestAuth } from "../common/http";
import { ACCESS_COOKIE } from "../common/tokens";
import type { AccessRule } from "./access.decorators";
import { AccessGuard } from "./access.guard";
import type { SessionResolver } from "./session-resolver.service";

const operator: RequestAuth = {
  userId: "u1",
  email: "o@example.test",
  role: "operator",
  sessionId: "s1",
  mustChangePassword: false,
};

function run(
  rule: AccessRule | undefined,
  opts: { token?: string; auth?: RequestAuth | null } = {},
) {
  const reflector = { getAllAndOverride: () => rule } as unknown as Reflector;
  const resolve = jest.fn().mockResolvedValue(opts.auth ?? null);
  const guard = new AccessGuard(reflector, { resolve } as unknown as SessionResolver);
  const request: HttpRequest = {
    method: "GET",
    headers: {},
    cookies: opts.token ? { [ACCESS_COOKIE]: opts.token } : {},
  };
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { result: guard.canActivate(context), request, resolve };
}

describe("AccessGuard", () => {
  it("refuses a route without an access rule", async () => {
    await expect(run(undefined, { token: "t", auth: operator }).result).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("allows public routes without looking up a session", async () => {
    const { result, resolve } = run({ kind: "public" });
    await expect(result).resolves.toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("returns 401 without a cookie or with an invalid session", async () => {
    await expect(run({ kind: "authenticated" }).result).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      run({ kind: "authenticated" }, { token: "bad", auth: null }).result,
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("allows any role on authenticated routes and attaches the principal", async () => {
    const { result, request } = run({ kind: "authenticated" }, { token: "t", auth: operator });
    await expect(result).resolves.toBe(true);
    expect(request.auth).toEqual(operator);
  });

  it("checks roles exactly, with no hierarchy", async () => {
    await expect(
      run(
        { kind: "roles", roles: ["operator", "approver", "admin"] },
        { token: "t", auth: operator },
      ).result,
    ).resolves.toBe(true);
    const denied = run({ kind: "roles", roles: ["admin"] }, { token: "t", auth: operator });
    await expect(denied.result).rejects.toBeInstanceOf(ForbiddenException);
    expect(denied.request.auth).toBeUndefined();
  });
});
