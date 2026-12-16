import { randomInt } from "node:crypto";
import type { Fetch } from "../src/github/github-app.client";
import { APP_EVENTS, APP_PERMISSIONS } from "../src/github/installation-rules";

export interface FakeRepository {
  id: number;
  owner: string;
  name: string;
  defaultBranch: string;
  /** Null: the App isn't installed on it. */
  installation: {
    id: number;
    permissions: Record<string, string>;
    events: string[];
    suspended_at: string | null;
  } | null;
}

/** GitHub's side of connecting a repository: the three calls the API makes, and nothing else. */
export class FakeGitHub {
  /** "METHOD /path" of every call, in order. */
  readonly calls: string[] = [];
  /** Every credential the API sent or received. */
  readonly credentials = new Set<string>();
  private readonly repositories = new Map<string, FakeRepository>();
  /** Runs before each answer. Return a Response to replace the answer. */
  intercept: ((call: string) => Response | undefined | Promise<Response | undefined>) | undefined;

  constructor(private readonly tokenPrefix = "ghs_e2e") {}

  add(over: Partial<FakeRepository> = {}): FakeRepository {
    const repository: FakeRepository = {
      id: randomInt(1, 2 ** 47),
      owner: "Octo-Org",
      name: `repo-${randomInt(1, 2 ** 47)}`,
      defaultBranch: "main",
      installation: {
        id: randomInt(1, 2 ** 47),
        permissions: { ...APP_PERMISSIONS },
        events: [...APP_EVENTS],
        suspended_at: null,
      },
      ...over,
    };
    this.repositories.set(`${repository.owner}/${repository.name}`.toLowerCase(), repository);
    return repository;
  }

  /** The old name then answers 404, as GitHub really does for an App (smoke test, 2026-12-16). */
  rename(repository: FakeRepository, name: string): FakeRepository {
    this.repositories.delete(`${repository.owner}/${repository.name}`.toLowerCase());
    return this.add({ ...repository, name });
  }

  readonly fetch: Fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const call = `${init?.method} ${pathname}`;
    this.calls.push(call);
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    this.credentials.add(authorization.replace(/^bearer /i, ""));
    const replaced = await this.intercept?.(call);
    if (replaced) return replaced;
    const issuing = /^POST \/app\/installations\/(\d+)\/access_tokens$/.exec(call);
    if (issuing) {
      const { repositories = [] } = JSON.parse(String(init?.body)) as { repositories?: string[] };
      const covered = [...this.repositories.values()].filter(
        (r) =>
          r.installation?.id === Number(issuing[1]) &&
          repositories.some((name) => name.toLowerCase() === r.name.toLowerCase()),
      );
      if (covered.length !== repositories.length) return json(422, { message: "Unprocessable" });
      const token = `${this.tokenPrefix}-${randomInt(1, 2 ** 47)}`;
      this.credentials.add(token);
      return json(201, {
        token,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        repositories: covered.map(({ id, name }) => ({ id, name })),
      });
    }
    const [, owner, name, rest] =
      /^GET \/repos\/([^/]+)\/([^/]+)(\/installation)?$/.exec(call) ?? [];
    const repository = this.repositories.get(`${owner}/${name}`.toLowerCase());
    if (!repository) return json(404, { message: "Not Found" });
    if (rest) {
      return repository.installation
        ? json(200, repository.installation)
        : json(404, { message: "Not Found" });
    }
    return json(200, {
      id: repository.id,
      name: repository.name,
      owner: { login: repository.owner },
      default_branch: repository.defaultBranch,
    });
  };
}

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
