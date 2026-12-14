import { Injectable } from "@nestjs/common";
import { type ActorType, type AuditAction, AuditActionSchema } from "@agent-console/shared";
import type { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";

export interface AuditActor {
  type: ActorType;
  /** User id, agent job id, or a system component name. Omitted for anonymous actors. */
  id?: string;
}

export interface AuditEntry {
  actor: AuditActor;
  action: AuditAction;
  target?: { type: string; id: string };
  metadata?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
}

/** Metadata keys containing any of these words are replaced with "[REDACTED]", at any depth. */
const SENSITIVE_KEY =
  /pass(word)?|token|secret|cookie|authori[sz]ation|api[-_]?key|hash|credential/i;
export const REDACTED = "[REDACTED]";
/** Serialised metadata larger than this is replaced with a marker, so rows stay small. */
export const MAX_METADATA_BYTES = 4096;
const MAX_DEPTH = 5;

export function redactMetadata(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.map((item) => redactMetadata(item, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_KEY.test(key) ? REDACTED : redactMetadata(item, depth + 1),
      ]),
    );
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

function boundedMetadata(
  metadata: Record<string, unknown> | undefined,
): Prisma.InputJsonValue | undefined {
  if (metadata === undefined) return undefined;
  const redacted = redactMetadata(metadata) as Prisma.InputJsonObject;
  const bytes = Buffer.byteLength(JSON.stringify(redacted), "utf8");
  return bytes > MAX_METADATA_BYTES ? { truncated: true, originalBytes: bytes } : redacted;
}

function clip(value: string | undefined, max: number): string | undefined {
  return value === undefined ? undefined : value.slice(0, max);
}

/**
 * Append-only audit log writer. It has no update or delete methods, and the runtime database
 * user can't update or delete AuditLog rows either (see src/database/grants.ts).
 * Pass the transaction client to write the row in the same transaction as the change it records.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry, tx?: Prisma.TransactionClient): Promise<void> {
    const action = AuditActionSchema.parse(entry.action);
    const client = tx ?? this.prisma;
    await client.auditLog.create({
      data: {
        actorType: entry.actor.type,
        actorId: entry.actor.type === "anonymous" ? null : clip(entry.actor.id, 64),
        action,
        targetType: clip(entry.target?.type, 64),
        targetId: clip(entry.target?.id, 64),
        metadata: boundedMetadata(entry.metadata),
        ip: clip(entry.ip, 45),
        userAgent: clip(entry.userAgent, 512),
      },
    });
  }
}
