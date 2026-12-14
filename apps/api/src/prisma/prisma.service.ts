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
 * The mariadb driver expects a mariadb:// URL. MySQL 8 uses caching_sha2_password, which over a
 * non-TLS connection needs the server's RSA public key, so allow retrieving it unless the URL
 * already says otherwise. Use TLS (sslmode) for any connection that leaves the host.
 */
export function toMariaDbUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  if (url.protocol !== "mysql:" && url.protocol !== "mariadb:") {
    throw new Error("DATABASE_URL must be a mysql:// or mariadb:// URL");
  }
  url.protocol = "mariadb:";
  if (!url.searchParams.has("allowPublicKeyRetrieval")) {
    url.searchParams.set("allowPublicKeyRetrieval", "true");
  }
  return url.toString();
}
