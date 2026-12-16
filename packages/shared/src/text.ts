import { z } from "zod";

/** Half of a surrogate pair on its own. MySQL's JSON type refuses it. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/**
 * Text written by the agent, or copied by it from a reviewed repository. Never trust it: show it
 * as plain text only (no markdown, HTML or automatic links).
 */
export const untrustedText = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((text) => !LONE_SURROGATE.test(text), "must be well-formed Unicode");
