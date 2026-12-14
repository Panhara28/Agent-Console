import { Controller, Get, Module, Req } from "@nestjs/common";
import { Authenticated, OPERATOR_ROLES, Public, Roles } from "../../src/access/access.decorators";
import type { HttpRequest } from "../../src/common/http";

/** Test-only routes, one per kind of access rule. Mounted by e2e tests behind the real guards. */
@Controller("probe")
class ProbeController {
  @Public()
  @Get("public")
  publicRoute(): { ok: true } {
    return { ok: true };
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

  @Get("no-rule")
  noRule(): { ok: true } {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
export class ProbeModule {}
