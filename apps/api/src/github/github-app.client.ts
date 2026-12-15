import { createAppAuth } from "@octokit/auth-app";
import { request as octokitRequest } from "@octokit/request";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { IdSchema, RefSchema } from "./events/fields";

export const GITHUB_API = "https://api.github.com";
/** Per call, response body included. */
export const GITHUB_TIMEOUT_MS = 5_000;

/** Injection token for the fetch used to reach GitHub. Tests replace it; nothing else does. */
export const GITHUB_FETCH = Symbol("GITHUB_FETCH");
export type Fetch = typeof globalThis.fetch;

export type GitHubFailure = "not_found" | "redirected" | "refused" | "unavailable";

/**
 * The only error this client throws. It never carries Octokit's error, which holds the request
 * with its Authorization header and GitHub's response.
 */
export class GitHubError extends Error {
  constructor(
    readonly failure: GitHubFailure,
    /** GitHub's HTTP status, when there was a response. */
    readonly status?: number,
  ) {
    super(`GitHub request failed: ${failure}${status === undefined ? "" : ` (${status})`}`);
    this.name = "GitHubError";
  }
}

class RedirectRefused extends Error {}

/**
 * Wraps fetch so every call goes to GITHUB_API, has a deadline and never follows a redirect: the
 * request carries a credential, and a redirect means the repository was renamed or moved.
 */
export function guardedFetch(fetch: Fetch, timeoutMs = GITHUB_TIMEOUT_MS): Fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== GITHUB_API) throw new Error("Refused a request outside the GitHub API");
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw new RedirectRefused();
    }
    return response;
  };
}

function toGitHubError(err: unknown): GitHubError {
  if (err instanceof GitHubError) return err;
  const { cause, status, response } = err as {
    cause?: unknown;
    status?: unknown;
    response?: unknown;
  };
  if (cause instanceof RedirectRefused) return new GitHubError("redirected");
  // Octokit reports a network failure as status 500 without a response.
  if (response === undefined || typeof status !== "number") return new GitHubError("unavailable");
  if (status === 404) return new GitHubError("not_found", status);
  return new GitHubError(status >= 500 || status === 429 ? "unavailable" : "refused", status);
}

const InstallationSchema = z.object({
  id: IdSchema,
  suspended_at: z.string().nullish(),
  permissions: z.record(z.string().regex(/^[a-z_]{1,64}$/), z.string().regex(/^[a-z]{1,16}$/)),
  events: z.array(z.string()),
});

const RepositorySchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(100),
  owner: z.object({ login: z.string().min(1).max(100) }),
  default_branch: RefSchema,
});

export interface Installation {
  id: number;
  suspended: boolean;
  permissions: Record<string, string>;
  events: string[];
}

export interface GitHubRepository {
  id: number;
  owner: string;
  name: string;
  defaultBranch: string;
}

/**
 * Calls GitHub as the App. The only file that imports Octokit. No retries, and no token is kept:
 * each one is requested for a single call and dropped.
 */
@Injectable()
export class GitHubAppClient {
  private readonly request: typeof octokitRequest;
  private readonly auth: ReturnType<typeof createAppAuth> | undefined;
  private readonly slug: string | undefined;

  constructor(@Inject(APP_CONFIG) config: AppConfig, @Inject(GITHUB_FETCH) fetch: Fetch) {
    this.request = octokitRequest.defaults({
      baseUrl: GITHUB_API,
      headers: { "user-agent": "agent-console", "x-github-api-version": "2022-11-28" },
      request: { fetch: guardedFetch(fetch) },
    });
    const { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY_BASE64: key } = config;
    this.slug = config.GITHUB_APP_SLUG;
    if (appId !== undefined && key !== undefined && this.slug !== undefined) {
      this.auth = createAppAuth({
        appId,
        privateKey: key.export({ type: "pkcs8", format: "pem" }) as string,
        request: this.request,
        // By default auth-app keeps tokens in memory for an hour.
        cache: { get: () => "", set: () => undefined },
      });
    }
  }

  get configured(): boolean {
    return this.auth !== undefined;
  }

  /** Where a repository owner installs the App. */
  get installUrl(): string {
    return `https://github.com/apps/${this.slug}/installations/new`;
  }

  /** The App's installation that covers this repository; null if there is none. */
  async findInstallation(owner: string, name: string): Promise<Installation | null> {
    try {
      const { token } = await this.appAuth({ type: "app" });
      const { data } = await this.request("GET /repos/{owner}/{repo}/installation", {
        owner,
        repo: name,
        headers: { authorization: `bearer ${token}` },
      });
      const found = InstallationSchema.parse(data);
      return {
        id: found.id,
        suspended: Boolean(found.suspended_at),
        permissions: found.permissions,
        events: found.events,
      };
    } catch (err) {
      const failure = toGitHubError(err);
      if (failure.failure === "not_found") return null;
      throw failure;
    }
  }

  /** Reads one repository with a token that covers only that repository, and only its metadata. */
  async readRepository(
    installationId: number,
    owner: string,
    name: string,
  ): Promise<GitHubRepository> {
    try {
      const { token } = await this.appAuth({
        type: "installation",
        installationId,
        repositoryNames: [name],
        permissions: { metadata: "read" },
      });
      const { data } = await this.request("GET /repos/{owner}/{repo}", {
        owner,
        repo: name,
        headers: { authorization: `bearer ${token}` },
      });
      const found = RepositorySchema.parse(data);
      return {
        id: found.id,
        owner: found.owner.login,
        name: found.name,
        defaultBranch: found.default_branch,
      };
    } catch (err) {
      throw toGitHubError(err);
    }
  }

  private get appAuth(): ReturnType<typeof createAppAuth> {
    if (!this.auth) throw new Error("The GitHub App is not configured");
    return this.auth;
  }
}
