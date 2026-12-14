import { Controller, Get, Module, Post } from "@nestjs/common";
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { AppModule } from "../app.module";
import { loadEnv } from "../config/env";
import { Audited, Public, Roles } from "./access.decorators";
import { findRouteRuleViolations } from "./route-rules";

const config = loadEnv({
  DATABASE_URL: "mysql://u:p@127.0.0.1:1/none",
  WEB_ORIGIN: "http://localhost:3000",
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
    @Module({ controllers: [BadController] })
    class BadModule {}

    expect(await violationsFor([BadModule])).toEqual([
      "BadController.noRule: no access rule",
      "BadController.notAudited: state-changing route without @Audited",
    ]);
  });
});
