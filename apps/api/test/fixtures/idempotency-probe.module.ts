import { randomBytes } from "node:crypto";
import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Module,
  Param,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import { z } from "zod";
import { Audited, OPERATOR_ROLES, Roles } from "../../src/access/access.decorators";
import { AuditService } from "../../src/audit/audit.service";
import {
  clientInfo,
  type HttpRequest,
  type HttpResponse,
  requireAuth,
} from "../../src/common/http";
import { ZodValidationPipe } from "../../src/common/zod-validation.pipe";
import { RequiredIdempotencyKey } from "../../src/idempotency/idempotency-key.decorator";
import { IdempotencyService } from "../../src/idempotency/idempotency.service";

const ParamSchema = z.string().uuid();
const BodySchema = z.object({ name: z.string().max(100), note: z.string().optional() }).strict();
type ProbeBody = z.output<typeof BodySchema>;

/** Lets a test pause or fail the change while its transaction is open. Reset it after each test. */
export const probe: { duringApply: () => Promise<void>; applied: number } = {
  duringApply: () => Promise.resolve(),
  applied: 0,
};

/** Test-only stand-in for a job-start endpoint (the first real one arrives in PR 3b). */
@Controller("idempotency-probe")
class IdempotencyProbeController {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
  ) {}

  @Roles(...OPERATOR_ROLES)
  @Audited("repository.connected")
  @Post(":id")
  async start(
    @Param("id", new ZodValidationPipe(ParamSchema)) id: string,
    @Body(new ZodValidationPipe(BodySchema)) body: ProbeBody,
    @RequiredIdempotencyKey() key: string,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<{ id: string; name: string }> {
    const { userId } = requireAuth(req);
    const result = await this.idempotency.run(
      { userId, method: "POST", route: "/idempotency-probe/:id", key, params: { id }, body },
      {
        authorize: async (tx) => {
          const rows = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM \`User\` WHERE id = ${userId} AND disabledAt IS NULL FOR SHARE`;
          if (rows.length === 0) throw new ForbiddenException();
        },
        apply: async (tx) => {
          probe.applied++;
          const repository = await tx.repository.create({
            data: {
              githubRepoId: BigInt(`0x${randomBytes(6).toString("hex")}`),
              installationId: 1n,
              owner: "idempotency-probe",
              name: body.name,
              defaultBranch: "main",
            },
            select: { id: true, name: true },
          });
          await this.audit.record(
            {
              actor: { type: "user", id: userId },
              action: "repository.connected",
              target: { type: "repository", id: repository.id },
              ...clientInfo(req),
            },
            tx,
          );
          if (body.name === "conflict") throw new ConflictException("probe conflict");
          await probe.duringApply();
          return { status: 202, body: repository };
        },
      },
    );
    res.status(result.status);
    return result.body;
  }
}

@Module({ controllers: [IdempotencyProbeController] })
export class IdempotencyProbeModule {}
