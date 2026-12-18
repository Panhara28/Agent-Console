import { z } from "zod";
import { IdSchema } from "./ids";

// The contract between the broker and the model gateway's control API.
// Usage (GET and DELETE /jobs/:id) is a JobUsage.

/** POST /jobs. The gateway lowers both limits to its own maximums. */
export const RegisterGatewayJobRequestSchema = z
  .object({
    jobId: IdSchema,
    maxCostUsd: z.number().positive(),
    timeLimitSeconds: z.number().int().positive(),
  })
  .strict();
export type RegisterGatewayJobRequest = z.infer<typeof RegisterGatewayJobRequestSchema>;

/** The only secret a sandbox gets. Never log it. It ends with the job. */
export const RegisterGatewayJobResponseSchema = z.object({ credential: z.string() }).strict();
export type RegisterGatewayJobResponse = z.infer<typeof RegisterGatewayJobResponseSchema>;
