import type { AgentRunner } from "./agent/agent-runner.js";
import type { JobsConfig } from "./config.js";
import type { Fetch } from "./http.js";
import { ApiClient } from "./jobs/api-client.js";
import { JobConsumer } from "./jobs/job-consumer.js";
import type { ReporterTimes } from "./jobs/job-reporter.js";
import { runJob } from "./jobs/run-job.js";
import type { Log } from "./log.js";
import { GitHubSource } from "./source/github-source.js";

export interface WorkerOptions {
  config: JobsConfig;
  runner: AgentRunner;
  log: Log;
  /** Tests replace these. */
  queueName?: string;
  gitHubFetch?: Fetch;
  reporterTimes?: Partial<ReporterTimes>;
}

/** Takes jobs from the queue until `close`, which stops the current job and reports it as failed. */
export function startWorker(options: WorkerOptions): { close: () => Promise<void> } {
  const { config, runner, log, queueName, gitHubFetch, reporterTimes } = options;
  const shutdown = new AbortController();
  const api = new ApiClient({ baseUrl: config.apiUrl, token: config.apiToken });
  const source = new GitHubSource({ log, fetch: gitHubFetch });
  const consumer = new JobConsumer({
    redisUrl: config.redisUrl,
    queueName,
    log,
    handle: (jobId) =>
      runJob(jobId, { api, source, runner, log, reporterTimes, shutdown: shutdown.signal }),
  });
  return {
    close: async () => {
      shutdown.abort();
      await consumer.close();
    },
  };
}
