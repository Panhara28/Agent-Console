import { z } from "zod";
import { API_URL } from "@/lib/env";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
    readonly body?: unknown,
  ) {
    super(`API request failed with status ${status}`);
    this.name = "ApiError";
  }
}

/** Runs one task at a time. */
export type Lock = <T>(task: () => Promise<T>) => Promise<T>;

export function inMemoryLock(): Lock {
  let previous: Promise<unknown> = Promise.resolve();
  return (task) => {
    const next = previous.then(task, task);
    previous = next;
    return next;
  };
}

const tabLock = inMemoryLock();

/** One at a time across every tab of this browser, where Web Locks exist. */
const browserLock: Lock = async (task) =>
  typeof navigator !== "undefined" && navigator.locks
    ? await navigator.locks.request("ac-refresh", task)
    : await tabLock(task);

/** These answer for the session themselves: a 401 from them is never retried. */
const SESSION_PATHS = ["/auth/login", "/auth/refresh", "/auth/logout"];

const ErrorBodySchema = z.object({ code: z.string().optional() });

async function toError(response: Response): Promise<ApiError> {
  const json: unknown = await response.json().catch(() => null);
  const body = ErrorBodySchema.safeParse(json);
  const retryAfter = Number(response.headers.get("retry-after") ?? NaN);
  return new ApiError(
    response.status,
    body.success ? body.data.code : undefined,
    Number.isFinite(retryAfter) ? retryAfter : undefined,
    json,
  );
}

export interface ApiClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  lock?: Lock;
}

export function createApiClient({ baseUrl, fetch: send, lock = browserLock }: ApiClientOptions) {
  async function request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: object,
    extra: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    const call = () =>
      (send ?? fetch)(`${baseUrl}${path}`, {
        method,
        credentials: "include",
        cache: "no-store",
        signal,
        headers: extra,
        ...(body
          ? {
              headers: { "Content-Type": "application/json", ...extra },
              body: JSON.stringify(body),
            }
          : {}),
      });

    let response = await call();
    if (response.status === 401 && !SESSION_PATHS.includes(path)) {
      // Using a refresh token twice revokes the session, so only one caller may refresh, and
      // each one first checks whether another has already done it.
      response = await lock(async () => {
        const again = await call();
        if (again.status !== 401) return again;
        const refreshed = await (send ?? fetch)(`${baseUrl}/auth/refresh`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        return refreshed.ok ? call() : again;
      });
    }
    if (!response.ok) throw await toError(response);
    return response;
  }

  return {
    async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
      return schema.parse(await (await request("GET", path)).json());
    },
    /** A response whose body is read as it arrives. */
    async stream(path: string, headers: Record<string, string>, signal: AbortSignal) {
      return request("GET", path, undefined, headers, signal);
    },
    async patch(path: string, body: object): Promise<Response> {
      return request("PATCH", path, body);
    },
    async post(
      path: string,
      body: object = {},
      headers?: Record<string, string>,
    ): Promise<Response> {
      return request("POST", path, body, headers);
    },
  };
}

export const api = createApiClient({ baseUrl: API_URL });
