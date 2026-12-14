import { type DynamicModule, Module, type Type } from "@nestjs/common";
import { AccessModule } from "./access/access.module";
import { AuditModule } from "./audit/audit.module";
import { ConfigModule } from "./config/config.module";
import type { AppConfig } from "./config/env";
import { HealthController } from "./health/health.controller";
import { PrismaModule } from "./prisma/prisma.module";

@Module({})
export class AppModule {
  /** `extraImports` lets e2e tests mount test-only controllers behind the real guards. */
  static forRoot(config: AppConfig, extraImports: Type[] = []): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        PrismaModule,
        AuditModule,
        AccessModule,
        ...extraImports,
      ],
      controllers: [HealthController],
    };
  }
}
