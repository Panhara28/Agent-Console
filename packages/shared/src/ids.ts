import { z } from "zod";

/**
 * One of our own ids. Lowercased, as they are stored: MySQL ignores case when it compares them,
 * but Prisma doesn't when it joins related rows.
 */
export const IdSchema = z.uuid().transform((id) => id.toLowerCase());
