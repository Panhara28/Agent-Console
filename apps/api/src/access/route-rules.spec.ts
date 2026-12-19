import {
  All,
  Body,
  Controller,
  Get,
  Headers,
  Module,
  Param,
  Post,
  Query,
  SetMetadata,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { AppModule } from "../app.module";
import { loadEnv } from "../config/env";
import { WebhookSignatureGuard } from "../github/webhook-signature.guard";
import { RequiredIdempotencyKey } from "../idempotency/idempotency-key.decorator";
import {
  AllowPendingPasswordChange,
  Audited,
  Authenticated,
  Public,
  Roles,
  ALLOW_PENDING_PASSWORD_CHANGE,
  SKIP_CSRF,
  SkipCsrf,
  WorkerOnly,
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

  it("pins the routes that skip the CSRF check", async () => {
    // Adding to this list is a security decision: review it, don't just update the test.
    const skipping = (await routesFor()).filter((r) => r.skipsCsrf || r.classSkipsCsrf);
    expect(
      skipping.map((r) => [r.route, r.path, r.verifiesWebhookSignature, r.rule?.kind]).sort(),
    ).toEqual([
      ["InternalJobsController.changeSet", "/internal/jobs/:id/change-set", false, "worker"],
      ["InternalJobsController.events", "/internal/jobs/:id/events", false, "worker"],
      ["InternalJobsController.sourceToken", "/internal/jobs/:id/source-token", false, "worker"],
      ["InternalJobsController.start", "/internal/jobs/:id/start", false, "worker"],
      ["WebhookController.receive", "/webhooks/github", true, "public"],
    ]);
  });

  it("keeps @WorkerOnly() routes, and nothing else, under /internal/", async () => {
    @Controller("outside")
    class OutsideController {
      @WorkerOnly()
      @Get()
      read(): string {
        return "x";
      }
    }
    @Controller("internal/mixed")
    class InsideController {
      @Public()
      @Get("open")
      open(): string {
        return "x";
      }
      @Roles("admin")
      @Get("admin")
      admin(): string {
        return "x";
      }
      @WorkerOnly()
      @Get("ok")
      ok(): string {
        return "x";
      }
    }
    @WorkerOnly()
    @Controller("internal/class")
    class ClassWorkerController {
      @Get()
      read(): string {
        return "x";
      }
    }
    @Controller(["internal/several", "several"])
    class SeveralPathsController {
      @WorkerOnly()
      @Get()
      read(): string {
        return "x";
      }
    }
    @Module({
      controllers: [
        OutsideController,
        InsideController,
        ClassWorkerController,
        SeveralPathsController,
      ],
    })
    class WorkerRoutesModule {}
    expect((await violationsFor([WorkerRoutesModule])).sort()).toEqual([
      "ClassWorkerController.read: @WorkerOnly() at class level",
      "InsideController.admin: @WorkerOnly() and the /internal/ path must go together",
      "InsideController.open: @WorkerOnly() and the /internal/ path must go together",
      "OutsideController.read: @WorkerOnly() and the /internal/ path must go together",
      "SeveralPathsController.read: several paths on one route; this scan checks only one",
    ]);
  });

  it("allows @SkipCsrf() only on a handler that verifies a webhook signature", async () => {
    class OtherGuard {
      canActivate(): boolean {
        return true;
      }
    }
    @Controller("skips")
    class SkipsController {
      @Public()
      @SkipCsrf()
      @Audited("auth.logout")
      @Post("bare")
      bare(): string {
        return "x";
      }
      @Public()
      @SkipCsrf()
      @UseGuards(OtherGuard)
      @Audited("auth.logout")
      @Post("other-guard")
      otherGuard(): string {
        return "x";
      }
      @Public()
      @SkipCsrf()
      @UseGuards(WebhookSignatureGuard)
      @Audited("auth.logout")
      @Post("signed")
      signed(): string {
        return "x";
      }
      @Public()
      @SetMetadata(SKIP_CSRF, 1) // truthy is enough for CsrfGuard, so the scan must see it
      @Audited("auth.logout")
      @Post("raw-metadata")
      rawMetadata(): string {
        return "x";
      }
      @Roles("admin")
      @SkipCsrf()
      @Get("read")
      read(): string {
        return "x";
      }
    }
    // The guard on the class doesn't count: it must be visible on the handler that opts out.
    @UseGuards(WebhookSignatureGuard)
    @Controller("class-guard")
    class ClassGuardController {
      @Public()
      @SkipCsrf()
      @Audited("auth.logout")
      @Post()
      receive(): string {
        return "x";
      }
    }
    @SkipCsrf()
    @Controller("class-skip")
    class ClassSkipController {
      @Public()
      @UseGuards(WebhookSignatureGuard)
      @Audited("auth.logout")
      @Post()
      receive(): string {
        return "x";
      }
    }
    @Module({ controllers: [SkipsController, ClassGuardController, ClassSkipController] })
    class SkipsModule {}
    expect((await violationsFor([SkipsModule])).sort()).toEqual(
      [
        "SkipsController.bare: @SkipCsrf() without WebhookSignatureGuard or @WorkerOnly() on the handler",
        "SkipsController.otherGuard: @SkipCsrf() without WebhookSignatureGuard or @WorkerOnly() on the handler",
        "SkipsController.rawMetadata: @SkipCsrf() without WebhookSignatureGuard or @WorkerOnly() on the handler",
        "SkipsController.read: @SkipCsrf() without WebhookSignatureGuard or @WorkerOnly() on the handler",
        "ClassGuardController.receive: @SkipCsrf() without WebhookSignatureGuard or @WorkerOnly() on the handler",
        "ClassSkipController.receive: @SkipCsrf() at class level",
      ].sort(),
    );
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
      @Roles("admin")
      @SetMetadata(ALLOW_PENDING_PASSWORD_CHANGE, 1) // truthy is enough for AccessGuard
      @Get("raw-metadata")
      rawMetadata(): string {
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
        "MarkedRoutesController.rawMetadata: @AllowPendingPasswordChange() on a route that isn't @Authenticated()",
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

      @Roles("admin")
      @Get("header/raw")
      rawHeader(@Headers("idempotency-key") key: string): string {
        return key;
      }

      @Roles("admin")
      @Get("header/validated")
      validatedHeader(@RequiredIdempotencyKey() key: string): string {
        return key;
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
        "InputsController.rawHeader: @Headers argument 0 without ZodValidationPipe",
      ].sort(),
    );
  });
});
