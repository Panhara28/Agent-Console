import { z } from "zod";
import { FindingEventSchema, LogEventSchema, StageChangedEventSchema } from "./jobs";
import { RunSchema } from "./runs";

// GET /runs/:id/events: what the API streams to browsers (server-sent events).

/**
 * Where to resume: the id of the last event received. Browsers send it when they reconnect. Empty
 * means from the start, as in the standard.
 */
export const LastEventIdSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,17})?$/, "must be an event id")
  .optional();

const stored = {
  /** The same value as the SSE `id:`. Grows within a run. */
  id: z.string(),
  jobId: z.string(),
  createdAt: z.string(),
};

/**
 * One SSE message: JSON in `data:`, with the default event name. Text in `log` and `finding`
 * comes from the agent or the reviewed repository: show it as plain text only.
 *
 * - `run` is the run as it is now. It comes first, and again whenever the run changes. It has no
 *   SSE id, so it never moves the place to resume from. Once its status is `succeeded` or
 *   `failed` it is the last message, and the client must close the stream (an EventSource would
 *   connect again).
 * - `finding` is provisional, always: the run can still fail, and then it has no findings. The
 *   results are at GET /runs/:id/findings, once the run has succeeded.
 */
export const RunStreamMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run"), run: RunSchema }).strict(),
  z
    .object({
      ...stored,
      type: z.literal("stage_changed"),
      payload: StageChangedEventSchema.shape.payload,
    })
    .strict(),
  z.object({ ...stored, type: z.literal("log"), payload: LogEventSchema.shape.payload }).strict(),
  z
    .object({
      ...stored,
      type: z.literal("finding"),
      provisional: z.literal(true),
      payload: FindingEventSchema.shape.payload,
    })
    .strict(),
]);
export type RunStreamMessage = z.infer<typeof RunStreamMessageSchema>;

/** `code` of the 429 when the user has too many event streams open. */
export const TOO_MANY_STREAMS = "too_many_streams" as const;
