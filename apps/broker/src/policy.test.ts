import { clamp, engineSupported, networkArguments, runArguments } from "./policy.js";
import { JOB_ID } from "./testing/fakes.js";

const request = {
  jobId: JOB_ID,
  type: "security_review" as const,
  maxTurns: 60,
  maxCostUsd: 5,
  timeLimitSeconds: 1800,
};
const settings = { image: "ghcr.io/x/sandbox@sha256:" + "a".repeat(64), runtime: "runsc" };

describe("the sandbox's arguments", () => {
  const args = runArguments(request, settings, "10.99.0.2");
  const value = (flag: string) => args.filter((_, i) => args[i - 1] === flag);

  it("isolate the container", () => {
    expect(value("--runtime")).toEqual(["runsc"]);
    expect(value("--network")).toEqual([`ac-job-${JOB_ID}`]);
    expect(value("--user")).toEqual(["10001:10001"]);
    expect(value("--cap-drop")).toEqual(["ALL"]);
    expect(value("--security-opt")).toEqual(["no-new-privileges"]);
    expect(value("--memory")).toEqual(value("--memory-swap"));
    expect(value("--pids-limit")).toEqual(["256"]);
    expect(value("--add-host")).toEqual(["gateway:10.99.0.2"]);
    expect(args).toContain("--read-only");
    expect(args).toContain("--init");
    expect(value("--pull")).toEqual(["never"]);
    expect(value("--tmpfs").every((mount) => /nosuid,nodev,noexec,size=/.test(mount))).toBe(true);
  });

  it("never mount anything, share a namespace or raise a privilege", () => {
    for (const flag of [
      "--privileged",
      "--volume",
      "-v",
      "--mount",
      "--volumes-from",
      "--cap-add",
      "--device",
      "--pid",
      "--ipc",
      "--userns",
      "--uts",
      "--publish",
      "-p",
      "--env-file",
    ]) {
      expect(args).not.toContain(flag);
    }
    expect(args.join(" ")).not.toMatch(/docker\.sock|unconfined/i);
    expect(args.filter((arg) => arg === "host" || arg.endsWith("=host"))).toEqual([]);
  });

  it("never carry the credential, only the name of its variable", () => {
    expect(value("--env")).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL=http://gateway:4200"]);
  });

  it("put only the job's type and numbers after the image", () => {
    expect(args.slice(args.indexOf(settings.image) + 1)).toEqual([
      "--type",
      "security_review",
      "--max-turns",
      "60",
      "--max-budget-usd",
      "5",
    ]);
  });
});

describe("the job's network", () => {
  it("is internal, has no host address and no IPv6", () => {
    const args = networkArguments(JOB_ID);
    expect(args).toContain("--internal");
    expect(args).toContain("--ipv6=false");
    expect(args).toContain("com.docker.network.bridge.gateway_mode_ipv4=isolated");
  });
});

describe("clamp", () => {
  it("lowers what is over the maximums, and keeps what is below", () => {
    expect(
      clamp({ ...request, maxTurns: 1_000, maxCostUsd: 1_000, timeLimitSeconds: 1e6 }),
    ).toEqual(request);
    const less = { ...request, maxTurns: 5, maxCostUsd: 1, timeLimitSeconds: 60 };
    expect(clamp(less)).toEqual(less);
  });
});

describe("engineSupported", () => {
  it("needs Docker Engine 28 or later", () => {
    for (const ok of ["28.0.0", "29.10.2", "30.1.0\n"]) expect(engineSupported(ok)).toBe(true);
    for (const old of ["27.5.1", "25.0.3", "", "unknown", "v29"])
      expect(engineSupported(old)).toBe(false);
  });
});
