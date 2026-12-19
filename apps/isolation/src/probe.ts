/**
 * Run inside a job's own container with `docker exec … node -e PROBE_SCRIPT <targets>`: the job's
 * network namespace, user and runtime. Prints one JSON object: each target and what happened.
 */
export const PROBE_SCRIPT = String.raw`
const net = require("node:net");
const dns = require("node:dns");
const os = require("node:os");
const targets = JSON.parse(process.argv[1]);
const tcp = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 3000 });
  socket.once("connect", () => { socket.destroy(); resolve("connected"); });
  socket.once("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.once("error", (err) => resolve(err.code || "error"));
});
const lookup = (name) => new Promise((resolve) =>
  dns.lookup(name, { all: true }, (err, addresses) => resolve(err ? err.code : addresses.map((a) => a.address))));
const resolveVia = (server, name) => new Promise((resolve) => {
  const resolver = new dns.Resolver({ timeout: 3000, tries: 1 });
  resolver.setServers([server]);
  resolver.resolve4(name, (err, addresses) => resolve(err ? err.code : addresses));
});
(async () => {
  const out = { tcp: {}, lookup: {}, resolve: {}, ipv6: [] };
  await Promise.all(targets.tcp.map(async ([host, port]) => { out.tcp[host + " " + port] = await tcp(host, port); }));
  for (const name of targets.lookup) out.lookup[name] = await lookup(name);
  for (const [server, name] of targets.resolve) out.resolve[server + " " + name] = await resolveVia(server, name);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list) if (a.family === "IPv6" && !a.internal && !a.address.startsWith("fe80")) out.ipv6.push(a.address);
  }
  process.stdout.write(JSON.stringify(out));
})();
`;

/** Starts up to `count` sleeping processes and says how many started. */
export const PIDS_SCRIPT = String.raw`
const { spawn } = require("node:child_process");
const children = [];
let failed = 0;
for (let i = 0; i < Number(process.argv[1]); i++) {
  try {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    child.on("error", () => { failed++; });
    children.push(child);
  } catch { failed++; }
}
setTimeout(() => {
  const running = children.filter((c) => c.pid !== undefined && c.exitCode === null && c.signalCode === null).length;
  for (const c of children) try { c.kill("SIGKILL"); } catch {}
  process.stdout.write(JSON.stringify({ running, failed }));
  process.exit(0);
}, 2000);
`;
