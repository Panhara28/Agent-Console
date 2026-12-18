import { request } from "node:http";
import {
  type JobUsage,
  JobUsageSchema,
  RegisterGatewayJobResponseSchema,
} from "@agent-console/shared";

/** The gateway's control API, over its Unix socket. */
export interface GatewayControl {
  register(jobId: string, maxCostUsd: number, timeLimitSeconds: number): Promise<string>;
  usage(jobId: string): Promise<JobUsage>;
  end(jobId: string): Promise<JobUsage>;
}

export class GatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayError";
  }
}

export function gatewayControl(socketPath: string, token: string): GatewayControl {
  const call = (method: string, path: string, body?: object) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          method,
          path,
          timeout: 10_000,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            try {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString()),
              });
            } catch {
              reject(new GatewayError("The gateway's answer isn't JSON"));
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new GatewayError("The gateway didn't answer")));
      req.on("error", (err) =>
        reject(
          err instanceof GatewayError ? err : new GatewayError("The gateway can't be reached"),
        ),
      );
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const usage = async (method: string, jobId: string) => {
    const res = await call(method, `/jobs/${jobId}`);
    const parsed = JobUsageSchema.safeParse(res.body);
    if (res.status !== 200 || !parsed.success)
      throw new GatewayError(`The gateway answered ${res.status}`);
    return parsed.data;
  };
  return {
    async register(jobId, maxCostUsd, timeLimitSeconds) {
      const res = await call("POST", "/jobs", { jobId, maxCostUsd, timeLimitSeconds });
      const parsed = RegisterGatewayJobResponseSchema.safeParse(res.body);
      if (res.status !== 201 || !parsed.success)
        throw new GatewayError(`The gateway answered ${res.status}`);
      return parsed.data.credential;
    },
    usage: (jobId) => usage("GET", jobId),
    end: (jobId) => usage("DELETE", jobId),
  };
}
