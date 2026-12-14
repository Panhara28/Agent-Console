import { PrismaService, toMariaDbUrl } from "./prisma.service";

describe("toMariaDbUrl", () => {
  it("converts mysql:// to mariadb:// and allows public key retrieval", () => {
    const url = new URL(toMariaDbUrl("mysql://app:pw@127.0.0.1:3306/agent_console"));
    expect(url.protocol).toBe("mariadb:");
    expect(url.username).toBe("app");
    expect(url.pathname).toBe("/agent_console");
    expect(url.searchParams.get("allowPublicKeyRetrieval")).toBe("true");
  });

  it.each(["localhost", "127.0.0.1", "[::1]", "mysql", "agent-console-mysql"])(
    "allows key retrieval for local host %p",
    (host) => {
      const url = new URL(toMariaDbUrl(`mysql://app:pw@${host}:3306/x`));
      expect(url.searchParams.get("allowPublicKeyRetrieval")).toBe("true");
    },
  );

  it.each(["db.example.com", "10.0.0.5", "203.0.113.9"])(
    "doesn't allow key retrieval for remote host %p (TLS required)",
    (host) => {
      const url = new URL(toMariaDbUrl(`mysql://app:pw@${host}:3306/x`));
      expect(url.searchParams.has("allowPublicKeyRetrieval")).toBe(false);
    },
  );

  it("keeps an explicit allowPublicKeyRetrieval setting", () => {
    const url = new URL(toMariaDbUrl("mysql://app:pw@db:3306/x?allowPublicKeyRetrieval=false"));
    expect(url.searchParams.get("allowPublicKeyRetrieval")).toBe("false");
  });

  it("rejects other protocols without echoing the URL", () => {
    expect(() => toMariaDbUrl("postgres://u:secret@h/db")).toThrow(
      "DATABASE_URL must be a mysql:// or mariadb:// URL",
    );
    try {
      toMariaDbUrl("postgres://u:secret@h/db");
    } catch (err) {
      expect(String(err)).not.toContain("secret");
    }
  });
});

describe("PrismaService", () => {
  it("can be constructed without connecting to a database", async () => {
    const prisma = new PrismaService("mysql://u:p@127.0.0.1:1/none");
    // PrismaClient returns a Proxy from its constructor, so check behaviour rather than instanceof.
    expect(typeof prisma.onModuleDestroy).toBe("function");
    expect(typeof prisma.$transaction).toBe("function");
    await prisma.onModuleDestroy();
  });
});
