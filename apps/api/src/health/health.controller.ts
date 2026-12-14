import { Controller, Get } from "@nestjs/common";
import type { HealthResponse } from "@agent-console/shared";
import { Public } from "../access/access.decorators";

@Controller("health")
export class HealthController {
  // Liveness only. Readiness (/ready, checks DB and Redis) comes in a later phase.
  @Public()
  @Get()
  check(): HealthResponse {
    return { status: "ok" };
  }
}
