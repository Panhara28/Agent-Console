import { z } from "zod";

/** Response body of the api and worker `GET /health` endpoints. */
export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** Response body of the api `GET /ready` endpoint. No details about which dependency failed. */
export const ReadyResponseSchema = z
  .object({
    status: z.enum(["ok", "unavailable"]),
  })
  .strict();

export type ReadyResponse = z.infer<typeof ReadyResponseSchema>;
