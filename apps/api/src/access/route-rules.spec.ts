import { All, Body, Controller, Get, Module, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { AppModule } from "../app.module";
import { loadEnv } from "../config/env";
import { Audited, Public, Roles } from "./access.decorators";
import { findRouteRuleViolations } from "./route-rules";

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

describe("route access conventions", () => {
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
