import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "../generated/prisma/client";

/**
 * Prisma client for the app's runtime database user (DATABASE_URL).
 * The connection is opened lazily on the first query, so constructing it never touches the network.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(databaseUrl: string) {
    super({ adapter: new PrismaMariaDb(toMariaDbUrl(databaseUrl)) });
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
  return url.toString();
}
