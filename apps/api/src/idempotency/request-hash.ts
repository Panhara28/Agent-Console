import { createHash } from "node:crypto";

/** JSON with sorted object keys, so the order a client sends fields in doesn't matter. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 (hex) of a request's validated input. `params` is part of it because keys are scoped to
 * the route template: without it, one key could replay an answer for another resource.
 */
export function hashRequest(input: { params: unknown; body: unknown }): string {
  // The round trip drops undefined fields and turns dates into strings, as on the wire.
  const plain: unknown = JSON.parse(JSON.stringify(input));
  return createHash("sha256").update(canonicalJson(plain), "utf8").digest("hex");
}
