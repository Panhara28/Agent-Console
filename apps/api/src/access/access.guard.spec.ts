import {
  type ExecutionContext,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PasswordChangeRequiredErrorSchema } from "@agent-console/shared";
import type { HttpRequest, RequestAuth } from "../common/http";
import { ACCESS_COOKIE } from "../common/tokens";
import type { AppConfig } from "../config/env";
import {
  type AccessRule,
  AllowPendingPasswordChange,
  Authenticated,
  Roles,
} from "./access.decorators";
import { AccessGuard } from "./access.guard";
import type { SessionResolver } from "./session-resolver.service";

const operator: RequestAuth = {
  userId: "u1",
  email: "o@example.test",
  role: "operator",
  sessionId: "s1",
  mustChangePassword: false,
};

const config = { WORKER_API_TOKEN: "w".repeat(32) } as AppConfig;
const handler = (): void => undefined;

function run(
  rule: AccessRule | undefined,
  opts: { token?: string; auth?: RequestAuth | null; allowPending?: boolean } = {},
) {
  const reflector = {
    getAllAndOverride: () => rule,
    get: jest.fn(() => opts.allowPending),
  } as unknown as Reflector;
  const resolve = jest.fn().mockResolvedValue(opts.auth ?? null);
  const guard = new AccessGuard(reflector, { resolve } as unknown as SessionResolver, config);
  const request: HttpRequest = {
    method: "GET",
    headers: {},
    cookies: opts.token ? { [ACCESS_COOKIE]: opts.token } : {},
  };
  const context = {
    getHandler: () => handler,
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

  describe("pending password change", () => {
    const flagged: RequestAuth = { ...operator, mustChangePassword: true };
    const admin: RequestAuth = { ...flagged, role: "admin" };

    async function denial(promise: Promise<boolean>): Promise<ForbiddenException> {
      const err: unknown = await promise.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ForbiddenException);
      return err as ForbiddenException;
    }

    it.each([
      ["authenticated", { kind: "authenticated" } as const],
      ["roles including the user's", { kind: "roles", roles: ["operator", "admin"] } as const],
    ])(
      "refuses a flagged session on an unmarked %s route with the shared 403 body",
      async (_n, rule) => {
        const denied = run(rule, { token: "t", auth: flagged });
        const err = await denial(denied.result);
        expect(err.getStatus()).toBe(403);
        expect(PasswordChangeRequiredErrorSchema.parse(err.getResponse())).toEqual({
          statusCode: 403,
          error: "Forbidden",
          message: "Password change required",
          code: "password_change_required",
        });
        expect(denied.request.auth).toBeUndefined();
      },
    );

    it("checks the flag before the role: a flagged admin is refused on admin routes too", async () => {
      const err = await denial(
        run({ kind: "roles", roles: ["admin"] }, { token: "t", auth: admin }).result,
      );
      expect(PasswordChangeRequiredErrorSchema.safeParse(err.getResponse()).success).toBe(true);
    });

    it("answers a flagged session on a route it has no role for with the same 403 code, not a plain one", async () => {
      const err = await denial(
        run({ kind: "roles", roles: ["admin"] }, { token: "t", auth: flagged }).result,
      );
      expect(PasswordChangeRequiredErrorSchema.safeParse(err.getResponse()).success).toBe(true);
    });

    it("lets a flagged session through on a handler marked @AllowPendingPasswordChange()", async () => {
      const { result, request } = run(
        { kind: "authenticated" },
        { token: "t", auth: flagged, allowPending: true },
      );
      await expect(result).resolves.toBe(true);
      expect(request.auth).toEqual(flagged);
    });

    it("still applies the role rule on a marked route", async () => {
      await expect(
        run({ kind: "roles", roles: ["admin"] }, { token: "t", auth: flagged, allowPending: true })
          .result,
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("never restricts a session without the flag, marked route or not", async () => {
      await expect(
        run({ kind: "authenticated" }, { token: "t", auth: operator }).result,
      ).resolves.toBe(true);
    });

    it("lets public routes through without looking at sessions", async () => {
      const { result, resolve } = run({ kind: "public" }, { token: "t", auth: flagged });
      await expect(result).resolves.toBe(true);
      expect(resolve).not.toHaveBeenCalled();
    });

    it("returns 401, not the password change code, without a valid session", async () => {
      await expect(run({ kind: "authenticated" }).result).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  describe("with the real Reflector: the pending-password-change marker counts only on the handler", () => {
    const flaggedUser: RequestAuth = { ...operator, mustChangePassword: true };

    @AllowPendingPasswordChange() // class level: must NOT allow anything
    @Authenticated()
    class ClassMarked {
      unmarked(): void {}
      @Roles("operator")
      rolesUnmarked(): void {}
    }

    @Authenticated()
    class HandlerMarked {
      @AllowPendingPasswordChange()
      marked(): void {}
      unmarked(): void {}
    }

    function runReal(controller: { prototype: object }, method: string) {
      const resolve = jest.fn().mockResolvedValue(flaggedUser);
      const guard = new AccessGuard(
        new Reflector(),
        { resolve } as unknown as SessionResolver,
        config,
      );
      const request: HttpRequest = {
        method: "GET",
        headers: {},
        cookies: { [ACCESS_COOKIE]: "t" },
      };
      const context = {
        getHandler: () => (controller.prototype as Record<string, unknown>)[method],
        getClass: () => controller,
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext;
      return { result: guard.canActivate(context), request };
    }

    it.each([
      ["ClassMarked.unmarked", ClassMarked, "unmarked"],
      ["ClassMarked.rolesUnmarked", ClassMarked, "rolesUnmarked"],
      ["HandlerMarked.unmarked", HandlerMarked, "unmarked"],
    ] as const)("refuses a flagged session on %s", async (_name, controller, method) => {
      const { result, request } = runReal(controller, method);
      const err = await result.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(
        PasswordChangeRequiredErrorSchema.safeParse((err as ForbiddenException).getResponse())
          .success,
      ).toBe(true);
      expect(request.auth).toBeUndefined();
    });

    it("lets a flagged session through on a handler-level marker", async () => {
      const { result, request } = runReal(HandlerMarked, "marked");
      await expect(result).resolves.toBe(true);
      expect(request.auth).toEqual(flaggedUser);
    });
  });
});

describe("AccessGuard on a @WorkerOnly() route", () => {
  const secret = "w".repeat(32);

  function call(authorization: string | undefined) {
    const resolve = jest.fn().mockResolvedValue({ ...operator, role: "admin" });
    const reflector = { getAllAndOverride: () => ({ kind: "worker" }) } as unknown as Reflector;
    const guard = new AccessGuard(
      reflector,
      { resolve } as unknown as SessionResolver,
      {
        WORKER_API_TOKEN: secret,
      } as AppConfig,
    );
    const request: HttpRequest = {
      method: "POST",
      headers: { authorization },
      cookies: { [ACCESS_COOKIE]: "t" },
    };
    const context = {
      getHandler: () => handler,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    return { result: guard.canActivate(context), resolve, request };
  }

  it("admits the worker's bearer token, without a session or a principal", async () => {
    const { result, resolve, request } = call(`Bearer ${secret}`);
    await expect(result).resolves.toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(request.auth).toBeUndefined();
  });

  it.each([undefined, "", secret, "Bearer ", `Bearer ${secret}x`, `Basic ${secret}`, "Bearer w"])(
    "refuses %p, even with an admin's session cookie",
    async (authorization) => {
      const { result, resolve } = call(authorization);
      await expect(result).rejects.toBeInstanceOf(UnauthorizedException);
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it("is off when no token is configured", async () => {
    const guard = new AccessGuard(
      { getAllAndOverride: () => ({ kind: "worker" }) } as unknown as Reflector,
      {} as SessionResolver,
      {} as AppConfig,
    );
    const context = {
      getHandler: () => handler,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({ method: "POST", headers: { authorization: "Bearer undefined" } }),
      }),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
