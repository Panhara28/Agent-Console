import { Controller, Get } from "@nestjs/common";
import type { HealthResponse } from "@agent-console/shared";
import { Public } from "../access/access.decorators";

@Controller("health")
export class HealthController {
  // Liveness only: no dependency checks. Readiness is GET /ready (ReadyController).
  @Public()
  @Get()
  check(): HealthResponse {
    return { status: "ok" };
  }
}
