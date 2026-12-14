import { Body, Controller, Get, HttpCode, Module, Post, Req } from "@nestjs/common";
import { z } from "zod";
import { Authenticated, OPERATOR_ROLES, Public, Roles } from "../../src/access/access.decorators";
import type { HttpRequest } from "../../src/common/http";
import { ZodValidationPipe } from "../../src/common/zod-validation.pipe";

const EchoSchema = z.object({ name: z.string().max(100_000) }).strict();

/** Test-only routes, one per kind of access rule. Mounted by e2e tests behind the real guards. */
@Controller("probe")
class ProbeController {
  @Public()
  @Get("public")
  publicRoute(): { ok: true } {
    return { ok: true };
  }

  /** Throws a plain Error, which Nest logs and answers with 500. Used by the log-hygiene test. */
  @Public()
  @Get("boom")
  boom(): never {
    throw new Error("probe failure");
  }

  @Authenticated()
  @Get("signed-in")
  signedIn(@Req() request: HttpRequest): { role: string | undefined } {
    return { role: request.auth?.role };
  }

  @Roles(...OPERATOR_ROLES)
  @Get("operator")
  operatorRoute(): { ok: true } {
    return { ok: true };
  }

  @Roles("admin")
  @Get("admin")
  adminRoute(): { ok: true } {
    return { ok: true };
  }

  @Public()
  @HttpCode(200)
  @Post("echo")
  echo(@Body(new ZodValidationPipe(EchoSchema)) body: z.output<typeof EchoSchema>): {
    name: string;
  } {
    return { name: body.name };
  }

  @Get("no-rule")
  noRule(): { ok: true } {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
export class ProbeModule {}
