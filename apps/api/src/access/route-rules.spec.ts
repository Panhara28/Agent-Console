import { All, Body, Controller, Get, Module, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { AppModule } from "../app.module";
import { loadEnv } from "../config/env";
import {
  AllowPendingPasswordChange,
  Audited,
  Authenticated,
  Public,
  Roles,
} from "./access.decorators";
import { findRouteRuleViolations, listRoutes } from "./route-rules";

const config = loadEnv({
  DATABASE_URL: "mysql://u:p@127.0.0.1:1/none",
  WEB_ORIGIN: "http://localhost:3000",
  REDIS_URL: "redis://127.0.0.1:1",
});

async function violationsFor(extra: Parameters<typeof AppModule.forRoot>[1] = []) {
  const moduleRef = await Test.createTestingModule({
    imports: [DiscoveryModule, AppModule.forRoot(config, extra)],
  }).compile();
  const result = findRouteRuleViolations(
    moduleRef.get(DiscoveryService),
    moduleRef.get(MetadataScanner),
    moduleRef.get(Reflector),
  );
  await moduleRef.close();
  return result;
}

async function routesFor() {
  const moduleRef = await Test.createTestingModule({
    imports: [DiscoveryModule, AppModule.forRoot(config)],
  }).compile();
  const result = listRoutes(
    moduleRef.get(DiscoveryService),
    moduleRef.get(MetadataScanner),
    moduleRef.get(Reflector),
  );
  await moduleRef.close();
  return result;
}

describe("route access conventions", () => {
  it("pins the routes that stay usable while a password change is pending", async () => {
    // Adding to this list is a security decision: review it, don't just update the test.
    const allowed = (await routesFor())
      .filter((r) => r.allowsPendingPasswordChange)
      .map((r) => r.route)
      .sort();
    expect(allowed).toEqual(["AuthController.changePassword", "AuthController.me"]);
  });

  it("lists routes with their full paths and rules", async () => {
    const routes = await routesFor();
    const byRoute = new Map(routes.map((r) => [r.route, r]));
    expect(byRoute.get("UsersController.changeRole")).toMatchObject({
      path: "/users/:id/role",
      rule: { kind: "roles", roles: ["admin"] },
    });
    expect(byRoute.get("AuthController.me")).toMatchObject({
      path: "/auth/me",
      rule: { kind: "authenticated" },
    });
  });

  it("detects @AllowPendingPasswordChange() at class level and on non-@Authenticated routes", async () => {
    @AllowPendingPasswordChange()
    @Controller("marked-class")
    class MarkedClassController {
      @Authenticated()
      @Get()
      read(): string {
        return "x";
      }
    }
    @Controller("marked-routes")
    class MarkedRoutesController {
      @Public()
      @AllowPendingPasswordChange()
      @Get("public")
      open(): string {
        return "x";
      }
      @Roles("admin")
      @AllowPendingPasswordChange()
      @Get("admin")
      admin(): string {
        return "x";
      }
      @Authenticated()
      @AllowPendingPasswordChange()
      @Get("fine")
      fine(): string {
        return "x";
      }
    }
    @Module({ controllers: [MarkedClassController, MarkedRoutesController] })
    class MarkedModule {}
    expect((await violationsFor([MarkedModule])).sort()).toEqual(
      [
        "MarkedClassController.read: @AllowPendingPasswordChange() at class level",
        "MarkedRoutesController.open: @AllowPendingPasswordChange() on a route that isn't @Authenticated()",
        "MarkedRoutesController.admin: @AllowPendingPasswordChange() on a route that isn't @Authenticated()",
      ].sort(),
    );
  });

  it("every route in the app has an access rule, and every state change is audited", async () => {
    expect(await violationsFor()).toEqual([]);
  });

  it("detects a route without a rule and an unaudited state change", async () => {
    @Controller("bad")
    class BadController {
      @Get()
      noRule(): string {
        return "x";
      }

      @Roles("admin")
      @Post()
      notAudited(): string {
        return "x";
      }

      @Public()
      @Audited("auth.logout")
      @Post("ok")
      fine(): string {
        return "x";
      }
    }
    @Public()
    @Controller("open")
    class OpenController {
      @Audited("auth.logout")
      @Post()
      change(): string {
        return "x";
      }
    }

    const Id = z.string().uuid();
    @Controller("inputs")
    class InputsController {
      @Roles("admin")
      @All("any")
      anyMethod(): string {
        return "x";
      }

      @Roles("admin")
      @Audited("auth.logout")
      @Post(":id")
      raw(@Param("id") id: string, @Body() body: unknown, @Query("q") q: string): string {
        return `${id}${String(body)}${q}`;
      }

      @Roles("admin")
      @Get(":id")
      validated(@Param("id", new ZodValidationPipe(Id)) id: string): string {
        return id;
      }
    }

    @Module({ controllers: [BadController, OpenController, InputsController] })
    class BadModule {}

    expect((await violationsFor([BadModule])).sort()).toEqual(
      [
        "BadController.noRule: no access rule",
        "BadController.notAudited: state-changing route without @Audited",
        "OpenController.change: state-changing route under a class-level @Public()",
        "InputsController.anyMethod: state-changing route without @Audited",
        "InputsController.raw: @Param argument 0 without ZodValidationPipe",
        "InputsController.raw: @Body argument 1 without ZodValidationPipe",
        "InputsController.raw: @Query argument 2 without ZodValidationPipe",
      ].sort(),
    );
  });
});
