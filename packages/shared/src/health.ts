import { z } from "zod";

/** Response body of the api and worker `GET /health` endpoints. */
export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
