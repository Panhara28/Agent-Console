import type { SourceTokenResponse } from "@agent-console/shared";
import { z } from "zod";
import { BodyTooLargeError, deadline, type Fetch, readBody } from "../http.js";
import type { Log } from "../log.js";

const API_ORIGIN = "https://api.github.com";
/** Where GitHub's tarball endpoint redirects. The only other host the worker may reach. */
const DOWNLOAD_ORIGIN = "https://codeload.github.com";

export interface SourceLimits {
  /** Compressed bytes. The unpacked limits apply inside the sandbox. */
  tarballBytes: number;
  fileListBytes: number;
  files: number;
  pathLength: number;
  /** For each call, response body included. */
  requestMs: number;
  downloadMs: number;
}
export const SOURCE_LIMITS: SourceLimits = {
  tarballBytes: 100 * 1024 * 1024,
  // GitHub cuts the list at 100,000 entries or 7 MB, and says so.
  fileListBytes: 16 * 1024 * 1024,
  files: 50_000,
  pathLength: 1_024,
  requestMs: 30_000,
  downloadMs: 5 * 60_000,
};

/** The messages are our own words, so they are safe to log and to show. */
export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceError";
  }
}

export interface SourceEntry {
  /** Untrusted text, relative to the repository's root. */
  path: string;
  kind: "file" | "link" | "submodule";
  /** Git's blob hash (for a submodule, the commit). */
  sha: string;
}

export interface Source {
  commitSha: string;
  /** Everything in the commit except directories, from GitHub's own list. */
  entries: readonly SourceEntry[];
  /** Unopened. Only the sandbox unpacks it. */
  tarball: Buffer;
}

const KINDS = {
  "100644": "file",
  "100755": "file",
  // Written by very old versions of git.
  "100664": "file",
  "120000": "link",
  "160000": "submodule",
  "040000": null,
} as const;

/** Git itself refuses these names. One of them here would point outside the work directory. */
const isSafePath = (path: string) =>
  path.split("/").every((part) => !["", ".", ".."].includes(part) && !part.includes("\0"));

const treeSchema = (limits: SourceLimits) =>
  z.object({
    truncated: z.boolean(),
    tree: z.array(
      z.object({
        path: z.string().max(limits.pathLength).refine(isSafePath),
        mode: z.enum(Object.keys(KINDS) as [keyof typeof KINDS, ...(keyof typeof KINDS)[]]),
        sha: z.string().regex(/^[0-9a-f]{40}$/),
      }),
    ),
  });

const OWNER = /^[A-Za-z0-9-]{1,100}$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export interface GitHubSourceOptions {
  log: Log;
  fetch?: Fetch;
  limits?: Partial<SourceLimits>;
}

/** Reads one commit with the job's token. Never unpacks, lists or inspects what it downloads. */
export class GitHubSource {
  private readonly log: Log;
  private readonly fetch: Fetch;
  private readonly limits: SourceLimits;

  constructor({ log, fetch = globalThis.fetch, limits }: GitHubSourceOptions) {
    this.log = log;
    this.fetch = fetch;
    this.limits = { ...SOURCE_LIMITS, ...limits };
  }

  /** Revokes the token before it returns, whatever happens. */
  async download(grant: SourceTokenResponse, signal?: AbortSignal): Promise<Source> {
    try {
      if (!OWNER.test(grant.owner) || !NAME.test(grant.name)) {
        throw new SourceError("The repository's name isn't valid");
      }
      const entries = await this.fileList(grant, signal);
      const tarball = await this.tarball(grant, signal);
      return { commitSha: grant.commitSha, entries, tarball };
    } finally {
      await this.revoke(grant.token);
    }
  }

  private async fileList(
    grant: SourceTokenResponse,
    signal?: AbortSignal,
  ): Promise<readonly SourceEntry[]> {
    const url = `${repositoryUrl(grant)}/git/trees/${grant.commitSha}?recursive=1`;
    const what = "the commit's file list";
    const { fileListBytes, files, requestMs } = this.limits;
    const body = await this.guarded(what, async () => {
      const response = await this.callApi("GET", url, grant.token, deadline(requestMs, signal));
      await expectStatus(response, 200, what);
      return readBody(response, fileListBytes);
    });
    const list = treeSchema(this.limits).safeParse(parseJson(body));
    if (!list.success) throw new SourceError("GitHub's file list isn't valid");
    // Without the whole list, nobody can tell whether the tarball is complete.
    if (list.data.truncated) throw new SourceError("The commit has too many files to check");
    const entries = list.data.tree.flatMap(({ path, mode, sha }): SourceEntry[] => {
      const kind = KINDS[mode];
      return kind === null ? [] : [{ path, kind, sha }];
    });
    if (entries.length > files) throw new SourceError(`The commit has more than ${files} files`);
    if (new Set(entries.map(({ path }) => path)).size !== entries.length) {
      throw new SourceError("GitHub's file list names a file twice");
    }
    return entries;
  }

  private async tarball(grant: SourceTokenResponse, signal?: AbortSignal): Promise<Buffer> {
    const url = `${repositoryUrl(grant)}/tarball/${grant.commitSha}`;
    const what = "the source";
    const { requestMs, downloadMs, tarballBytes } = this.limits;
    return this.guarded(what, async () => {
      const redirect = await this.callApi("GET", url, grant.token, deadline(requestMs, signal));
      await expectStatus(redirect, 302, what);
      const target = downloadUrl(redirect.headers.get("location"));
      // A secret for a private repository: the URL itself gives access. No Authorization header.
      const response = await this.fetch(target, {
        method: "GET",
        headers: { "user-agent": "agent-console", "accept-encoding": "identity" },
        redirect: "manual",
        signal: deadline(downloadMs, signal),
      });
      await expectStatus(response, 200, what);
      // fetch would decompress the body, which nothing outside the sandbox may do.
      if (response.headers.has("content-encoding")) {
        await response.body?.cancel();
        throw new SourceError("GitHub sent the source in an unexpected form");
      }
      const body = await readBody(response, tarballBytes);
      if (body.length === 0) throw new SourceError("GitHub sent no source");
      return body;
    });
  }

  /** Never rejects: a token that can't be revoked still expires within an hour. */
  private async revoke(token: string): Promise<void> {
    try {
      // Not tied to the job's signal: a stopped job must give its token back too.
      const signal = deadline(this.limits.requestMs);
      const url = `${API_ORIGIN}/installation/token`;
      const response = await this.callApi("DELETE", url, token, signal);
      await expectStatus(response, 204, "the token's end");
      await response.body?.cancel();
    } catch {
      this.log("warn", "a source token couldn't be revoked; it expires within an hour");
    }
  }

  private callApi(
    method: "GET" | "DELETE",
    url: string,
    token: string,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "agent-console",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      signal,
    });
  }

  /** Replaces every foreign error, because those can quote a URL. */
  private async guarded<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof SourceError) throw err;
      if (err instanceof BodyTooLargeError) {
        throw new SourceError(`GitHub's answer for ${what} is over the size limit`);
      }
      throw new SourceError(`GitHub didn't send ${what} in time, or the connection failed`);
    }
  }
}

const repositoryUrl = ({ owner, name }: SourceTokenResponse) =>
  `${API_ORIGIN}/repos/${owner}/${name}`;

async function expectStatus(response: Response, status: number, what: string): Promise<void> {
  if (response.status === status) return;
  await response.body?.cancel();
  throw new SourceError(`GitHub refused to send ${what} (${response.status})`);
}

/** The one redirect that is followed. Anything else could send the download somewhere else. */
function downloadUrl(location: string | null): URL {
  let url: URL | undefined;
  try {
    url = new URL(location ?? "");
  } catch {
    // Refused below, like every other target.
  }
  if (url?.origin !== DOWNLOAD_ORIGIN || url.username !== "" || url.password !== "") {
    throw new SourceError("GitHub redirected the download to an unexpected place");
  }
  return url;
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}
