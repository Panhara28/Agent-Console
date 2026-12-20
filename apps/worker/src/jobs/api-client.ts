import {
  type ChangeSet,
  ChangeSetResponseSchema,
  type JobConflictCode,
  JobConflictCodeSchema,
  type JobEventsRequest,
  type JobEventsResponse,
  JobEventsResponseSchema,
  type SourceTokenResponse,
  SourceTokenResponseSchema,
  type StartJobResponse,
  StartJobResponseSchema,
} from "@agent-console/shared";
import { z } from "zod";
import { deadline, type Fetch, readBody } from "../http.js";

export const API_TIMEOUT_MS = 10_000;
/** The API calls GitHub several times, each with its own limit, before it answers. */
export const SOURCE_TOKEN_TIMEOUT_MS = 45_000;
/** The body is up to 2 MB. */
export const CHANGE_SET_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

/** The API said no for a reason it names. */
export class ApiConflictError extends Error {
  constructor(readonly code: JobConflictCode) {
    super(`The API answered 409 (${code})`);
    this.name = "ApiConflictError";
  }
}

/** No usable answer: the API is down, busy or slow. It may have acted on the request or not. */
export class ApiUnavailableError extends Error {
  constructor(readonly status?: number) {
    super(`The API isn't available${status === undefined ? "" : ` (${status})`}`);
    this.name = "ApiUnavailableError";
  }
}

/** The API refused the request, or its answer broke the contract. Repeating it can't help. */
export class ApiRefusedError extends Error {
  constructor(readonly status: number) {
    super(`The API refused the request (${status})`);
    this.name = "ApiRefusedError";
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  token: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

const ConflictSchema = z.object({ code: JobConflictCodeSchema });

/** The worker's side of /internal/jobs. Errors never carry the token or the API's answer. */
export class ApiClient {
  constructor(private readonly options: ApiClientOptions) {}

  /** Not safe to repeat: if the answer is lost, the job runs out of its lease and fails. */
  start(jobId: string): Promise<StartJobResponse> {
    return this.post(jobId, "start", {}, StartJobResponseSchema);
  }

  /** The job's only token. The caller must revoke it. */
  sourceToken(jobId: string, leaseId: string): Promise<SourceTokenResponse> {
    return this.post(
      jobId,
      "source-token",
      { leaseId },
      SourceTokenResponseSchema,
      SOURCE_TOKEN_TIMEOUT_MS,
    );
  }

  /** Safe to repeat: the API skips events it already has. */
  sendEvents(jobId: string, request: JobEventsRequest): Promise<JobEventsResponse> {
    return this.post(jobId, "events", request, JobEventsResponseSchema);
  }

  /** Safe to repeat: the API answers an identical change set again with 200. */
  changeSet(jobId: string, leaseId: string, changeSet: ChangeSet): Promise<{ files: number }> {
    return this.post(
      jobId,
      "change-set",
      { leaseId, changeSet },
      ChangeSetResponseSchema,
      CHANGE_SET_TIMEOUT_MS,
    );
  }

  private async post<T>(
    jobId: string,
    action: "start" | "source-token" | "events" | "change-set",
    body: object,
    schema: z.ZodType<T>,
    timeoutMs = this.options.timeoutMs ?? API_TIMEOUT_MS,
  ): Promise<T> {
    const { baseUrl, token, fetch = globalThis.fetch } = this.options;
    let status: number;
    let answer: Buffer;
    try {
      const response = await fetch(
        `${baseUrl}/internal/jobs/${encodeURIComponent(jobId)}/${action}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          // The request carries a credential, and the API never redirects.
          redirect: "error",
          signal: deadline(timeoutMs),
        },
      );
      status = response.status;
      answer = await readBody(response, MAX_RESPONSE_BYTES);
    } catch {
      throw new ApiUnavailableError();
    }
    if (status === 429 || status >= 500) throw new ApiUnavailableError(status);
    const parsed = parseJson(answer);
    if (status === 409) {
      const conflict = ConflictSchema.safeParse(parsed);
      if (conflict.success) throw new ApiConflictError(conflict.data.code);
    }
    const result = schema.safeParse(parsed);
    if (status !== 200 || !result.success) throw new ApiRefusedError(status);
    return result.data;
  }
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}
