import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "../generated/prisma/client";

/**
 * How long a statement waits for a row lock before MySQL gives up with error 1205, in seconds
 * (`innodb_lock_wait_timeout`, set on every pooled connection; the server default of 50 s is left
 * alone). Prisma's transaction timeout doesn't interrupt a statement blocked on a lock, so this is
 * what bounds a request queued behind the admin lock or a user's row lock. Must stay below
 * TRANSACTION_OPTIONS.timeout, so the lock wait ends first (prisma.service.spec.ts checks it).
 * A request that hits either limit answers 503 (DatabaseBusyFilter).
 */
export const LOCK_WAIT_TIMEOUT_SECONDS = 3;

/**
 * Interactive-transaction limits, pinned to Prisma's defaults so the relation to
 * LOCK_WAIT_TIMEOUT_SECONDS is explicit: `maxWait` for getting a connection from the pool,
 * `timeout` for the whole transaction (P2028 when either is exceeded).
 */
export const TRANSACTION_OPTIONS = { maxWait: 2_000, timeout: 5_000 } as const;

/**
 * Prisma client for the app's runtime database user (DATABASE_URL).
 * The connection is opened lazily on the first query, so constructing it never touches the network.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(databaseUrl: string) {
    super({
      adapter: new PrismaMariaDb(toMariaDbUrl(databaseUrl)),
      transactionOptions: TRANSACTION_OPTIONS,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

/**
 * Hosts where the MySQL server's RSA public key can be fetched over a non-TLS connection:
 * loopback, and single-label names such as a Docker Compose service ("mysql") on a private
 * network. Anywhere else, a machine-in-the-middle could hand over its own key and capture the
 * password, so connections must use TLS (add ssl=true, or set allowPublicKeyRetrieval
 * explicitly if you accept the risk).
 */
function isLocalDatabaseHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" || host === "::1" || host.startsWith("127.") || /^[a-z0-9-]+$/.test(host)
  );
}

/**
 * The mariadb driver expects a mariadb:// URL. MySQL 8's caching_sha2_password needs either TLS
 * or the server's RSA public key, so key retrieval is allowed by default only for local hosts
 * (see isLocalDatabaseHost). An explicit allowPublicKeyRetrieval in the URL always wins.
 *
 * Sets `innodb_lock_wait_timeout` through the driver's per-connection `sessionVariables` (a JSON
 * object), so every pooled connection gets it. Other session variables already in the URL are
 * kept; the app's lock wait always wins over one there.
 */
export function toMariaDbUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  if (url.protocol !== "mysql:" && url.protocol !== "mariadb:") {
    throw new Error("DATABASE_URL must be a mysql:// or mariadb:// URL");
  }
  url.protocol = "mariadb:";
  if (!url.searchParams.has("allowPublicKeyRetrieval") && isLocalDatabaseHost(url.hostname)) {
    url.searchParams.set("allowPublicKeyRetrieval", "true");
  }
  url.searchParams.set(
    "sessionVariables",
    JSON.stringify({
      ...existingSessionVariables(url),
      innodb_lock_wait_timeout: LOCK_WAIT_TIMEOUT_SECONDS,
    }),
  );
  return url.toString();
}

function existingSessionVariables(url: URL): Record<string, unknown> {
  const raw = url.searchParams.get("sessionVariables");
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    // Never echo the URL: it contains the password.
    throw new Error("DATABASE_URL sessionVariables must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}
