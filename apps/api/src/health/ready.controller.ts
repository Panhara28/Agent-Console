import { Controller, Get, Inject, ServiceUnavailableException } from "@nestjs/common";
import type { ReadyResponse } from "@agent-console/shared";
import type Redis from "ioredis";
import { Public } from "../access/access.decorators";
import { PrismaService } from "../prisma/prisma.service";
import { REDIS_CLIENT } from "../redis/redis.constants";

export const READY_CHECK_TIMEOUT_MS = 2_000;

/** Resolves true if `check` succeeds within the timeout; never throws. */
export async function passesWithin(check: () => Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([check().then(() => true as const), timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Readiness: MySQL and Redis both answer. Public (load balancers and the deploy healthcheck call
 * it) and deliberately vague: the response never says which dependency failed or why.
 */
@Controller("ready")
export class ReadyController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  @Public()
  @Get()
  async check(): Promise<ReadyResponse> {
    const [database, cache] = await Promise.all([
      passesWithin(() => this.prisma.$queryRaw`SELECT 1`, READY_CHECK_TIMEOUT_MS),
      passesWithin(() => this.redis.ping(), READY_CHECK_TIMEOUT_MS),
    ]);
    if (!database || !cache) {
      throw new ServiceUnavailableException({ status: "unavailable" } satisfies ReadyResponse);
    }
    return { status: "ok" };
  }
}
