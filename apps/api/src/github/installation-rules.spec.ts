import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_EVENTS, APP_PERMISSIONS, installationProblems } from "./installation-rules";
import { WEBHOOK_EVENTS } from "./webhook-events";

const good = { permissions: { ...APP_PERMISSIONS }, events: [...APP_EVENTS] };

describe("installationProblems", () => {
  it("accepts exactly the approved permissions, and extra events", () => {
    expect(installationProblems(good)).toEqual([]);
    expect(installationProblems({ ...good, events: [...APP_EVENTS, "push"] })).toEqual([]);
  });

  it.each(Object.keys(APP_PERMISSIONS))("refuses a missing %s", (name) => {
    const permissions = Object.fromEntries(
      Object.entries(good.permissions).filter(([key]) => key !== name),
    );
    expect(installationProblems({ ...good, permissions })).toEqual([
      `${name} must be ${APP_PERMISSIONS[name]}, not missing`,
    ]);
  });

  it.each([
    ["administration", "read"],
    ["workflows", "write"],
    ["secrets", "read"],
    ["toString", "read"],
  ])("refuses an extra permission: %s", (name, level) => {
    const permissions = { ...good.permissions, [name]: level };
    expect(installationProblems({ ...good, permissions })).toEqual([
      `${name} (${level}) must be removed`,
    ]);
  });

  it("refuses a higher or a lower level", () => {
    const permissions = { ...good.permissions, actions: "write", contents: "read" };
    expect(installationProblems({ ...good, permissions })).toEqual([
      "actions must be read, not write",
      "contents must be write, not read",
    ]);
  });

  it.each(APP_EVENTS)("refuses a missing %s event", (event) => {
    const events = APP_EVENTS.filter((e) => e !== event);
    expect(installationProblems({ ...good, events })).toEqual([`event ${event} is not subscribed`]);
  });

  it("requires exactly the events the API handles", () => {
    expect([...WEBHOOK_EVENTS.keys()].sort()).toEqual([...APP_EVENTS].sort());
  });

  it("matches the approved list in BUILD_PROMPT.md section 5.4", () => {
    const spec = readFileSync(join(__dirname, "../../../../BUILD_PROMPT.md"), "utf8");
    const section = /\*\*GitHub App least privilege:\*\*\n([\s\S]*?)- No administration/.exec(spec);
    const listed: Record<string, string> = {};
    for (const line of (section?.[1] ?? "").split("\n")) {
      const match = /^\s*- ([^:]+): (read and write|read)/.exec(line);
      if (!match) continue;
      for (const name of (match[1] ?? "").split(" and ")) {
        listed[name.toLowerCase().replace(" ", "_")] = match[2] === "read" ? "read" : "write";
      }
    }
    expect(listed).toEqual(APP_PERMISSIONS);
  });
});
