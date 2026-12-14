import { Controller, Get, Query } from "@nestjs/common";
import {
  type AuditLogEntry,
  type AuditLogPage,
  AuditLogPageSchema,
  type AuditLogQuery,
  AuditLogQuerySchema,
} from "@agent-console/shared";
import { Roles } from "../access/access.decorators";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { PrismaService } from "../prisma/prisma.service";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Admin-only, read-only view of the audit log, newest first. */
@Controller("audit-logs")
export class AuditLogController {
  constructor(private readonly prisma: PrismaService) {}

  @Roles("admin")
  @Get()
  async list(
    @Query(new ZodValidationPipe(AuditLogQuerySchema)) query: AuditLogQuery,
  ): Promise<AuditLogPage> {
    const rows = await this.prisma.auditLog.findMany({
      where: query.cursor ? { id: { lt: BigInt(query.cursor) } } : {},
      orderBy: { id: "desc" },
      take: query.limit + 1,
      // Exactly the AuditLogEntry fields. userAgent stays out of the API.
      select: {
        id: true,
        createdAt: true,
        actorType: true,
        actorId: true,
        action: true,
        targetType: true,
        targetId: true,
        metadata: true,
        ip: true,
      },
    });
    const page = rows.slice(0, query.limit);
    const items: AuditLogEntry[] = page.map((row) => ({
      ...row,
      id: row.id.toString(),
      createdAt: row.createdAt.toISOString(),
      metadata: asRecord(row.metadata),
    }));
    const last = page.at(-1);
    return AuditLogPageSchema.parse({
      items,
      nextCursor: rows.length > query.limit && last ? last.id.toString() : null,
    });
  }
}
