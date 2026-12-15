import { z } from "zod";

/** Field schemas shared by the webhook payloads. Limits match the columns in schema.prisma. */

/** A GitHub numeric id. z.int() refuses anything JSON.parse couldn't represent exactly. */
export const IdSchema = z.int().positive();

export const ShaSchema = z.string().regex(/^[0-9a-f]{40,64}$/);

/** A branch, tag or environment name: an identifier, so too long is an error, never cut. */
export const RefSchema = z.string().min(1).max(255);

/** A GitHub enum value such as "in_progress". Open-ended, because GitHub adds values. */
export const StateSchema = z.string().regex(/^[a-z_]{1,32}$/);

export const TimestampSchema = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

/** Display text: cut to the column size. By code point, so a surrogate pair is never split. */
export const displayText = (max: number) =>
  z.string().transform((v) => (v.length <= max ? v : [...v].slice(0, max).join("")));
