import { createAppAuth } from "@octokit/auth-app";
import { request as octokitRequest } from "@octokit/request";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { IdSchema, RefSchema } from "./events/fields";
import { installationProblems } from "./installation-rules";

export const GITHUB_API = "https://api.github.com";
/** Per call, response body included. */
export const GITHUB_TIMEOUT_MS = 5_000;
/** The answers we read are a few KB. Larger ones are refused before they fill the memory. */
export const GITHUB_MAX_RESPONSE_BYTES = 1024 * 1024;

/** Injection token for the fetch used to reach GitHub. Tests replace it; nothing else does. */
export const GITHUB_FETCH = Symbol("GITHUB_FETCH");
export type Fetch = typeof globalThis.fetch;

export type GitHubFailure =
  | "not_found"
  | "redirected"
  | "refused"
  | "unavailable"
  /** GitHub answered for another repository than the one the token covers. */
  | "mismatch"
  /** The installation is gone, suspended, or no longer has exactly the approved access. */
  | "not_approved";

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

/** Reads the whole body here, because Octokit hides a body that breaks off and has no size limit. */
async function readBody(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > GITHUB_MAX_RESPONSE_BYTES) throw new Error("GitHub's response is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Wraps fetch so every call goes to GITHUB_API, has a deadline and a size limit, and never follows
 * a redirect: the request carries a credential, and a redirect means the repository was renamed
 * or moved.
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
    const body = await readBody(response);
    return new Response(body.length > 0 ? body : null, {
      status: response.status,
      headers: response.headers,
    });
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

const BranchRefSchema = z.object({
  object: z.object({ type: z.literal("commit"), sha: z.string().regex(/^[0-9a-f]{40}$/) }),
});

/** A token that only reads one repository's contents. Never log or store it. */
export interface SourceToken {
  token: string;
  expiresAt: string;
  owner: string;
  name: string;
  /** The newest commit of the default branch. */
  commitSha: string;
}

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
 * Calls GitHub as the App. The only file that imports Octokit. No retries, and no token is kept
 * after the call it was requested for (identical concurrent calls may share one).
 */
@Injectable()
export class GitHubAppClient {
  private readonly logger = new Logger("GitHub");
  private readonly request: typeof octokitRequest;
  private readonly auth: ReturnType<typeof createAppAuth> | undefined;
  private readonly slug: string | undefined;

  constructor(@Inject(APP_CONFIG) config: AppConfig, @Inject(GITHUB_FETCH) fetch: Fetch) {
    this.request = octokitRequest.defaults({
      baseUrl: GITHUB_API,
      headers: { "user-agent": "agent-console", "x-github-api-version": "2022-11-28" },
      request: {
        fetch: guardedFetch(fetch),
        // Octokit writes deprecation notices to the console, with the URL.
        log: { warn: () => this.logger.warn("GitHub marked an API call we use as deprecated") },
      },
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
      const { token, repositoryIds } = await this.appAuth({
        type: "installation",
        installationId,
        repositoryNames: [name],
        permissions: { metadata: "read" },
      });
      if (!token) throw new GitHubError("unavailable");
      const { data } = await this.request("GET /repos/{owner}/{repo}", {
        owner,
        repo: name,
        headers: { authorization: `bearer ${token}` },
      });
      const found = RepositorySchema.parse(data);
      // The calls are tied together only by name, which can change hands between them. Accept
      // only the one repository the token covers, under the name that was checked.
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      if (
        repositoryIds?.length !== 1 ||
        repositoryIds[0] !== found.id ||
        !same(found.owner.login, owner) ||
        !same(found.name, name)
      ) {
        throw new GitHubError("mismatch");
      }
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

  /**
   * A `contents: read` token for exactly one repository, and the commit to read with it. The
   * installation is checked again first: it may have changed since the repository was connected.
   * The caller must revoke a token it doesn't hand out.
   */
  async createSourceToken(repository: {
    installationId: number;
    repositoryId: number;
    owner: string;
    name: string;
    /** The commit to read; the default branch's head when not given. */
    commitSha?: string;
  }): Promise<SourceToken> {
    const { installationId, repositoryId, owner, name } = repository;
    const installation = await this.findInstallation(owner, name);
    if (
      installation?.id !== installationId ||
      installation.suspended ||
      installationProblems(installation).length > 0
    ) {
      throw new GitHubError("not_approved");
    }
    let token: string | undefined;
    try {
      const issued = await this.appAuth({
        type: "installation",
        installationId,
        repositoryIds: [repositoryId],
        permissions: { contents: "read" },
      });
      if (!issued.token) throw new GitHubError("unavailable");
      token = issued.token;
      const permissions = issued.permissions ?? {};
      // GitHub adds metadata: read to every token.
      const tooMuch = Object.entries(permissions).some(
        ([permission, level]) => !["contents", "metadata"].includes(permission) || level !== "read",
      );
      const { data } = await this.request("GET /repos/{owner}/{repo}", {
        owner,
        repo: name,
        headers: { authorization: `bearer ${token}` },
      });
      const found = RepositorySchema.parse(data);
      if (
        tooMuch ||
        permissions.contents !== "read" ||
        issued.repositoryIds?.length !== 1 ||
        issued.repositoryIds[0] !== repositoryId ||
        found.id !== repositoryId
      ) {
        throw new GitHubError("mismatch");
      }
      let { commitSha } = repository;
      if (commitSha === undefined) {
        const { data: ref } = await this.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
          owner,
          repo: name,
          ref: `heads/${found.default_branch}`,
          headers: { authorization: `bearer ${token}` },
        });
        commitSha = BranchRefSchema.parse(ref).object.sha;
      }
      return {
        token,
        expiresAt: issued.expiresAt,
        owner: found.owner.login,
        name: found.name,
        commitSha,
      };
    } catch (err) {
      if (token !== undefined) await this.revokeToken(token);
      throw toGitHubError(err);
    }
  }

  /** Never rejects: a token that can't be revoked still expires within an hour. */
  async revokeToken(token: string): Promise<void> {
    try {
      await this.request("DELETE /installation/token", {
        headers: { authorization: `bearer ${token}` },
      });
    } catch {
      this.logger.warn("A source token couldn't be revoked; it expires within an hour");
    }
  }

  private get appAuth(): ReturnType<typeof createAppAuth> {
    if (!this.auth) throw new Error("The GitHub App is not configured");
    return this.auth;
  }
}
