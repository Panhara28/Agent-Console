import { Controller, Get, Inject, ServiceUnavailableException } from "@nestjs/common";
import type { ReadyResponse } from "@agent-console/shared";
import type Redis from "ioredis";
import { Public } from "../access/access.decorators";
import { PrismaService } from "../prisma/prisma.service";
import { REDIS_CLIENT } from "../redis/redis.constants";

export const READY_CHECK_TIMEOUT_MS = 2_000;
/** A result is reused for this long, so a flood of /ready requests can't tie up DB connections. */
export const READY_CACHE_MS = 1_000;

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

  private latest: { at: number; ready: Promise<boolean> } | null = null;

  @Public()
  @Get()
  async check(): Promise<ReadyResponse> {
    if (!(await this.ready())) {
      throw new ServiceUnavailableException({ status: "unavailable" } satisfies ReadyResponse);
    }
    return { status: "ok" };
  }

  /** One check at a time: concurrent and recent requests share the same result. */
  private ready(now = Date.now()): Promise<boolean> {
    if (this.latest && now - this.latest.at < READY_CACHE_MS) return this.latest.ready;
    const ready = Promise.all([
      passesWithin(() => this.prisma.$queryRaw`SELECT 1`, READY_CHECK_TIMEOUT_MS),
      passesWithin(() => this.redis.ping(), READY_CHECK_TIMEOUT_MS),
    ]).then(([database, cache]) => database && cache);
    this.latest = { at: now, ready };
    return ready;
  }
}
