import { jsonBytes } from "@agent-console/shared";

const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;

/**
 * At most `maxLength` characters of well-formed Unicode, as `untrustedText` demands. A copy: a
 * plain slice would keep the whole original in memory for as long as the piece is used.
 */
export function cutText(text: string, maxLength: number): string {
  const piece = text.slice(0, maxLength).replace(LONE_SURROGATE, "\uFFFD");
  return Buffer.from(piece, "utf8").toString("utf8");
}

/** The longest start of the text that takes at most `maxBytes` once it is JSON. */
export function cutToJsonBytes(text: string, maxBytes: number): string {
  // Every character takes at least one byte, so nothing longer can fit.
  const start = cutText(text, maxBytes);
  if (jsonBytes(start) <= maxBytes) return start;
  let fits = 0;
  let tooLong = start.length;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (jsonBytes(cutText(start, middle)) <= maxBytes) fits = middle;
    else tooLong = middle;
  }
  return cutText(start, fits);
}
