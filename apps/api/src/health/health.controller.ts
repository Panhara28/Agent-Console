import { Controller, Get } from "@nestjs/common";
import type { HealthResponse } from "@agent-console/shared";

@Controller("health")
export class HealthController {
  // Liveness only. Readiness (/ready, checks DB and Redis) comes in a later phase.
  @Get()
  check(): HealthResponse {
    return { status: "ok" };
  }
}
