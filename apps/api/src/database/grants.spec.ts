import { appUserGrantStatements, migrateUserGrantStatements } from "./grants";

const target = { database: "agent_console", user: "app", host: "%" };

describe("appUserGrantStatements", () => {
  const sql = appUserGrantStatements(target);

  it("revokes everything first so database-level grants can't override table grants", () => {
    expect(sql[0]).toBe("REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'app'@'%';");
    expect(sql[1]).toBe("SET DEFAULT ROLE NONE TO 'app'@'%';");
  });

  it("gives Approval, the record of who decided, only SELECT and INSERT", () => {
    expect(sql).toContain("GRANT SELECT, INSERT ON `agent_console`.`Approval` TO 'app'@'%';");
    expect(sql.join("\n")).not.toMatch(/(UPDATE|DELETE)[^;]*`Approval`/);
  });

  it("gives AuditLog only SELECT and INSERT", () => {
    expect(sql).toContain("GRANT SELECT, INSERT ON `agent_console`.`AuditLog` TO 'app'@'%';");
    expect(sql.join("\n")).not.toMatch(/(UPDATE|DELETE)[^;]*`AuditLog`/);
  });

  it("gives every other table read/write data access and no DDL", () => {
    for (const table of [
      "User",
      "Session",
      "RefreshToken",
      "Repository",
      "PullRequest",
      "CiCheck",
      "Deployment",
      "WebhookDelivery",
      "IdempotencyKey",
      "Run",
      "Job",
      "JobEvent",
      "Finding",
    ]) {
      expect(sql).toContain(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON \`agent_console\`.\`${table}\` TO 'app'@'%';`,
      );
    }
    expect(sql.join("\n")).not.toMatch(/ALTER|CREATE|ALL PRIVILEGES ON|_prisma_migrations/);
  });

  it.each([
    { ...target, database: "x`; -- injected" },
    { ...target, user: "app'@'%' IDENTIFIED BY 'x" },
    { ...target, host: "%'; -- injected" },
  ])("rejects unsafe identifiers %#", (bad) => {
    expect(() => appUserGrantStatements(bad)).toThrow(/Invalid/);
  });
});

describe("migrateUserGrantStatements", () => {
  it("grants the migration user full rights on the database only", () => {
    expect(migrateUserGrantStatements({ ...target, user: "migrator" })).toEqual([
      "GRANT ALL PRIVILEGES ON `agent_console`.* TO 'migrator'@'%';",
    ]);
  });
});
