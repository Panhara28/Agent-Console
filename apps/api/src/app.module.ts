import { type DynamicModule, Module, type Type } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { AccessModule } from "./access/access.module";
import { AuditModule } from "./audit/audit.module";
import { AuthModule } from "./auth/auth.module";
import { DatabaseBusyFilter } from "./common/database-busy.filter";
import { ConfigModule } from "./config/config.module";
import type { AppConfig } from "./config/env";
import { FindingsModule } from "./findings/findings.module";
import { GitHubModule } from "./github/github.module";
import { HealthController } from "./health/health.controller";
import { ReadyController } from "./health/ready.controller";
import { IdempotencyModule } from "./idempotency/idempotency.module";
import { JobsModule } from "./jobs/jobs.module";
import { PrismaModule } from "./prisma/prisma.module";
import { RedisModule } from "./redis/redis.module";
import { RepositoriesModule } from "./repositories/repositories.module";
import { RunsModule } from "./runs/runs.module";
import { UsersModule } from "./users/users.module";

@Module({})
export class AppModule {
  /** `extraImports` lets e2e tests mount test-only controllers behind the real guards. */
  static forRoot(config: AppConfig, extraImports: Type[] = []): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        PrismaModule,
        RedisModule,
        AuditModule,
        IdempotencyModule,
        AccessModule,
        AuthModule,
        UsersModule,
        GitHubModule,
        RepositoriesModule,
        JobsModule,
        RunsModule,
        FindingsModule,
        ...extraImports,
      ],
      controllers: [HealthController, ReadyController],
      // Temporary database contention answers 503 with Retry-After, never 500.
      providers: [{ provide: APP_FILTER, useClass: DatabaseBusyFilter }],
    };
  }
}
