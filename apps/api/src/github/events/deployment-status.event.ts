import { z } from "zod";
import type { WebhookEvent } from "../webhook-events";
import { IdSchema, RefSchema, ShaSchema, StateSchema, TimestampSchema } from "./fields";

// The payload's URLs (environment_url, log_url, target_url) are set by whoever runs the
// deployment, so they aren't stored.
const PayloadSchema = z.object({
  deployment_status: z.object({
    id: IdSchema,
    state: StateSchema,
    created_at: TimestampSchema,
  }),
  deployment: z.object({
    id: IdSchema,
    environment: RefSchema,
    ref: RefSchema,
    sha: ShaSchema,
  }),
});

/** Keeps the latest status of each deployment, ordered by GitHub's increasing status id. */
export const deploymentStatusEvent: WebhookEvent = {
  actions: new Set(["created"]),
  prepare(payload) {
    const { deployment, deployment_status: status } = PayloadSchema.parse(payload);
    const state = {
      environment: deployment.environment,
      ref: deployment.ref,
      sha: deployment.sha,
      state: status.state,
      latestStatusId: status.id,
      statusAt: status.created_at,
    };
    return async (tx, repositoryId) => {
      const key = {
        repositoryId_githubDeploymentId: { repositoryId, githubDeploymentId: deployment.id },
      };
      const stored = await tx.deployment.findUnique({
        where: key,
        select: { latestStatusId: true },
      });
      if (stored && stored.latestStatusId > state.latestStatusId) return false;
      await tx.deployment.upsert({
        where: key,
        create: { repositoryId, githubDeploymentId: deployment.id, ...state },
        update: state,
        select: { id: true },
      });
      return true;
    };
  },
};
