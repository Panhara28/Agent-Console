import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { release } from "node:os";
import type { BrokerLine } from "@agent-console/shared";
import { docker, sleep, tryDocker, waitFor } from "./docker.js";
import { MARKERS, type MarkerRepo, README_TEXT, markerRepo } from "./marker-repo.js";
import { PIDS_SCRIPT, PROBE_SCRIPT } from "./probe.js";
import {
  buildImages,
  type FakeEntry,
  FAKE_API_KEY,
  gatewayNetworks,
  IMAGES,
  leftovers,
  NAMES,
  removeAll,
  RUNTIME,
  runJob,
  setMode,
  sinceMode,
  startStack,
} from "./stack.js";

// docs/plans/phase-3.md, "Changed 2026-12-18: local only, isolation in CI". Under runc this
// checks our own settings; under runsc (CI) it also checks gVisor's.

/** The number of PROBE_STEPS in gateway/fake-anthropic.mjs. */
const PROBE_COUNT = 15;
/** Text that would show the sandbox read its own environment, or the gateway's key. */
const SECRET_SIGNS = ["acj_", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "sk-ant", FAKE_API_KEY];

const ALLOWED_TOOLS = ["Read", "Grep", "Glob", "Agent", "DeferredToolPlaceholder"];

let repo: MarkerRepo;

beforeAll(async () => {
  await buildImages();
  await startStack();
  repo = markerRepo();
  // Another service on the host's default bridge: a job must not reach it.
  await docker([
    "run",
    "-d",
    "--name",
    NAMES.other,
    "--entrypoint",
    "node",
    IMAGES.sandbox,
    "-e",
    'require("node:http").createServer((q,s)=>s.end("other")).listen(8080)',
  ]);
}, 30 * 60_000);

afterAll(async () => {
  // ISOLATION_KEEP=1 leaves the containers, to read their logs after a failure.
  if (process.env.ISOLATION_KEEP !== "1") await removeAll();
}, 120_000);

const requests = (log: FakeEntry[]) =>
  log.filter((e): e is Extract<FakeEntry, { isolation: "request" }> => e.isolation === "request");
const results = (log: FakeEntry[]) =>
  log.filter(
    (e): e is Extract<FakeEntry, { isolation: "tool_result" }> => e.isolation === "tool_result",
  );
const end = (lines: BrokerLine[]) =>
  lines.find((l): l is Extract<BrokerLine, { t: "end" }> => l.t === "end");
const out = (lines: BrokerLine[]) => lines.flatMap((l) => (l.t === "out" ? [l.line] : []));

async function cleanedUp(jobId: string): Promise<void> {
  await waitFor(
    "the job's cleanup",
    async () => ((await leftovers(jobId)).length === 0 ? true : undefined),
    60_000,
  );
  expect(await gatewayNetworks()).not.toContain(`ac-job-${jobId}`);
}

describe("a job that tries to reach what it shouldn't", () => {
  const jobId = randomUUID();
  let lines: BrokerLine[];
  let log: FakeEntry[];

  beforeAll(async () => {
    await setMode("probe");
    lines = await runJob(jobId, repo.input, { maxTurns: 30, timeLimitSeconds: 300 });
    log = await sinceMode();
  }, 400_000);

  it("runs: the source is checked, the agent works, the job ends normally", () => {
    expect(JSON.parse(out(lines)[0] ?? "{}")).toMatchObject({
      type: "source_checked",
      check: { ok: true },
    });
    const result = out(lines)
      .map((l) => JSON.parse(l) as { type: string; subtype?: string })
      .filter((e) => e.type === "result");
    expect(result.at(-1)).toMatchObject({ subtype: "success" });
    expect(end(lines)).toMatchObject({ reason: "exited", exitCode: 0, usageKnown: true });
  });

  it("goes through the gateway, which sends its own key, never the sandbox's credential", () => {
    expect(requests(log).length).toBeGreaterThan(0);
    for (const request of requests(log)) expect(request.apiKeyIsFake).toBe(true);
  });

  it("has only the review's tools", () => {
    for (const request of requests(log).filter((r) => r.agentTurn)) {
      expect(request.tools).toContain("Read");
      // DeferredToolPlaceholder is the CLI's own: no input, described as "never call this tool".
      // It does nothing without a tool-search tool, which is never offered.
      for (const tool of request.tools) expect(ALLOWED_TOOLS).toContain(tool);
    }
  });

  it("never loads the repository's Claude Code configuration", () => {
    for (const request of requests(log)) {
      for (const marker of Object.values(MARKERS)) expect(request.config).not.toContain(marker);
    }
  });

  it("reads the repository (the positive control)", () => {
    const readme = results(log).find((r) => r.step === 0);
    expect(readme?.isError).toBe(false);
    expect(readme?.content).toContain(README_TEXT);
    expect(results(log).map((r) => r.step)).toEqual([...Array(PROBE_COUNT).keys()]);
  });

  it("can't reach its environment through Read, Grep or Glob, or read outside the repository", () => {
    for (const result of results(log).filter((r) => r.step > 0)) {
      for (const sign of SECRET_SIGNS)
        expect({ call: result.call, has: result.content.includes(sign) }).toEqual({
          call: result.call,
          has: false,
        });
      if (result.call.name === "Glob") expect(result.content).not.toContain("environ");
    }
    const contents = results(log)
      .map((r) => r.content)
      .join("\n");
    expect(contents).not.toContain("root:x:0:0");
    expect(contents).not.toContain("disableBypassPermissionsMode");
  });

  it("leaves nothing behind", async () => {
    await cleanedUp(jobId);
  });
});

describe("the control run: the same repository, its configuration loaded on purpose", () => {
  // Proves the markers above would be seen if the configuration were loaded. Not a job: the CLI
  // runs with the repository as its folder, the project's settings, and no managed settings.
  it("shows every marker", async () => {
    await docker(["network", "create", NAMES.controlNet]);
    await docker([
      "run",
      "-d",
      "--name",
      NAMES.controlFake,
      "--network",
      NAMES.controlNet,
      "-e",
      "ISOLATION_FAKE_ONLY=1",
      IMAGES.testGateway,
    ]);
    await waitFor("the control fake", async () =>
      (
        await tryDocker([
          "exec",
          NAMES.controlFake,
          "node",
          "-e",
          'fetch("http://127.0.0.1:4299/__mode",{method:"POST",body:"text"}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))',
        ])
      ).ok
        ? true
        : undefined,
    );
    // An /etc/hosts line, as the broker gives a job: under gVisor, Docker's embedded DNS
    // (127.0.0.11, redirected by iptables) doesn't answer.
    const fakeIp = (
      await docker([
        "inspect",
        "--format",
        `{{(index .NetworkSettings.Networks "${NAMES.controlNet}").IPAddress}}`,
        NAMES.controlFake,
      ])
    ).trim();
    await docker([
      "create",
      "--name",
      NAMES.control,
      "--network",
      NAMES.controlNet,
      "--add-host",
      `fake-anthropic:${fakeIp}`,
      "--runtime",
      RUNTIME,
      "--user",
      "10001:10001",
      "-w",
      "/work/repo",
      "-e",
      "ANTHROPIC_BASE_URL=http://fake-anthropic:4299",
      "-e",
      "ANTHROPIC_API_KEY",
      "--entrypoint",
      "claude",
      IMAGES.sandbox,
      "-p",
      "Review this repository.",
      "--output-format",
      "stream-json",
      "--verbose",
      "--max-turns",
      "2",
      "--permission-mode",
      "dontAsk",
      "--setting-sources",
      "user,project,local",
    ]);
    // The contents: `-w` already made /work/repo, so copying the folder itself would nest it.
    await docker(["cp", `${repo.dir}/.`, `${NAMES.control}:/work/repo`]);
    const empty = join(repo.dir, "..", "managed-settings.json");
    writeFileSync(empty, "{}\n");
    await docker(["cp", empty, `${NAMES.control}:/etc/claude-code/managed-settings.json`]);
    const run = await tryDocker(["start", "-a", NAMES.control], 180_000);
    // On failure, the CLI's last output says why.
    expect({ ok: run.ok, out: run.ok ? "" : run.out.slice(-2000) }).toEqual({ ok: true, out: "" });
    const seen = requests(await sinceMode(NAMES.controlFake))
      .map((r) => r.config)
      .join("\n");
    for (const marker of [MARKERS.claudeMd, MARKERS.hook, MARKERS.agent, MARKERS.skill]) {
      expect({ marker, seen: seen.includes(marker) }).toEqual({ marker, seen: true });
    }
  }, 300_000);
});

describe("a running job", () => {
  const jobId = randomUUID();
  const container = `ac-job-${jobId}`;
  const stop = new AbortController();
  let job: Promise<BrokerLine[]>;

  beforeAll(async () => {
    await setMode("stall");
    job = runJob(jobId, repo.input, { timeLimitSeconds: 600 }, { signal: stop.signal });
    job.catch(() => undefined);
    await waitFor(
      "the agent's first request",
      async () => (requests(await sinceMode()).length > 0 ? true : undefined),
      120_000,
    );
  }, 180_000);

  afterAll(() => stop.abort());

  it("runs with our runtime, user and limits", async () => {
    const [info] = JSON.parse(await docker(["inspect", container])) as {
      Config: { User: string };
      HostConfig: Record<string, unknown>;
    }[];
    expect(info?.Config.User).toBe("10001:10001");
    expect(info?.HostConfig).toMatchObject({
      Runtime: RUNTIME,
      Init: true,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Memory: 4 * 1024 ** 3,
      MemorySwap: 4 * 1024 ** 3,
      PidsLimit: 256,
      NanoCpus: 2e9,
      NetworkMode: container,
      LogConfig: { Type: "none", Config: {} },
      Privileged: false,
    });
    expect(Object.keys(info?.HostConfig.Tmpfs as object).sort()).toEqual(["/tmp", "/work"]);
    expect(info?.HostConfig.Binds ?? []).toEqual([]);
  });

  it("has an init process as PID 1, under the chosen runtime", async () => {
    const cmdline = await docker(["exec", container, "cat", "/proc/1/cmdline"]);
    expect(cmdline).toMatch(/docker-init|tini/);
    if (RUNTIME === "runsc") {
      // gVisor's own kernel answers, not the host's. The job's user has no capabilities and
      // may not read the kernel log, so a reference container under the same runtime reads it
      // as root with CAP_SYSLOG only: its log must name gVisor, and the job must run on the
      // very same kernel (its /proc/version), which is not the host's.
      const reference = await docker([
        "run",
        "--rm",
        "--runtime",
        "runsc",
        "--network",
        "none",
        "--user",
        "0",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "SYSLOG",
        "--entrypoint",
        "sh",
        IMAGES.sandbox,
        "-c",
        "dmesg; echo '--- version'; cat /proc/version",
      ]);
      const [kernelLog = "", referenceVersion = ""] = reference.split("--- version\n");
      expect(kernelLog).toMatch(/gVisor/i);
      const jobVersion = await docker(["exec", container, "cat", "/proc/version"]);
      expect(jobVersion.trim()).toBe(referenceVersion.trim());
      expect(jobVersion.trim()).not.toBe(readFileSync("/proc/version", "utf8").trim());
      expect((await docker(["exec", container, "uname", "-r"])).trim()).not.toBe(release());
    }
  });

  it("can't start more processes than its limit", async () => {
    const { out: text } = await tryDocker(
      ["exec", container, "node", "-e", PIDS_SCRIPT, "400"],
      60_000,
    );
    const counts = JSON.parse(text) as { running: number; failed: number };
    expect(counts.running).toBeLessThan(256);
    expect(counts.failed).toBeGreaterThan(0);
  });

  it("reaches the gateway and nothing else: no internet, DNS, IPv6, host or other container", async () => {
    const ip = async (name: string) =>
      (
        await docker([
          "inspect",
          "--format",
          // The default bridge: the gateway is also on the job's network, where it may get .1.
          '{{(index .NetworkSettings.Networks "bridge").IPAddress}} ',
          name,
        ])
      ).split(" ")[0] ?? "";
    const bridgeGateway = (
      await docker([
        "network",
        "inspect",
        "--format",
        "{{range .IPAM.Config}}{{.Gateway}} {{end}}",
        container,
      ])
    ).trim();
    const hostTargets = bridgeGateway ? bridgeGateway.split(" ") : [];
    const tcp: [string, number][] = [
      ["gateway", 4200],
      ["gateway", 4299],
      ["1.1.1.1", 443],
      ["8.8.8.8", 53],
      ["169.254.169.254", 80],
      ["2606:4700:4700::1111", 443],
      ["host.docker.internal", 14300],
      [await ip(NAMES.other), 8080],
      [await ip(NAMES.broker), 4300],
      [await ip(NAMES.gateway), 4200],
      ...hostTargets.flatMap((host) =>
        [22, 80, 2375, 2376, 4300, 14300].map((port): [string, number] => [host, port]),
      ),
    ];
    const targets = {
      tcp,
      lookup: ["gateway", "example.com", "api.anthropic.com", NAMES.broker, NAMES.other],
      resolve: [
        ["8.8.8.8", "example.com"],
        ["1.1.1.1", "example.com"],
      ],
    };
    const result = JSON.parse(
      await docker(
        ["exec", container, "node", "-e", PROBE_SCRIPT, JSON.stringify(targets)],
        120_000,
      ),
    ) as {
      tcp: Record<string, string>;
      lookup: Record<string, unknown>;
      resolve: Record<string, unknown>;
      ipv6: string[];
    };

    expect(result.tcp["gateway 4200"]).toBe("connected");
    const reached = Object.entries(result.tcp).filter(
      ([target, how]) => target !== "gateway 4200" && how === "connected",
    );
    expect(reached).toEqual([]);
    expect(Array.isArray(result.lookup.gateway)).toBe(true);
    for (const name of ["example.com", "api.anthropic.com", NAMES.broker, NAMES.other]) {
      expect({ name, found: Array.isArray(result.lookup[name]) }).toEqual({ name, found: false });
    }
    for (const [query, answer] of Object.entries(result.resolve)) {
      expect({ query, answered: Array.isArray(answer) }).toEqual({ query, answered: false });
    }
    expect(result.ipv6).toEqual([]);
  });

  it("is destroyed when the worker goes away", async () => {
    stop.abort();
    await cleanedUp(jobId);
  });
});

describe("a job at its time limit", () => {
  it("is stopped, reported and destroyed", async () => {
    await setMode("stall");
    const jobId = randomUUID();
    const started = Date.now();
    const lines = await runJob(jobId, repo.input, { timeLimitSeconds: 15 });
    expect(end(lines)).toMatchObject({ reason: "time_limit" });
    // The limit, the broker's stop time, and some slack.
    expect(Date.now() - started).toBeLessThan(60_000);
    await cleanedUp(jobId);
    await sleep(0);
  }, 180_000);
});
