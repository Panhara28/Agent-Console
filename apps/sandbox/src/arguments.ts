import { z } from "zod";

/** The broker's arguments to the image. Fixed in shape: anything else stops the sandbox. */
const ArgumentsSchema = z
  .object({
    type: z.enum(["security_review", "explain_finding", "plan_fix"]),
    maxTurns: z.coerce.number().int().min(1).max(60),
    maxBudgetUsd: z.coerce.number().positive().max(5),
  })
  .strict();
export type SandboxArguments = z.infer<typeof ArgumentsSchema>;

const FLAGS: Record<string, keyof SandboxArguments> = {
  "--type": "type",
  "--max-turns": "maxTurns",
  "--max-budget-usd": "maxBudgetUsd",
};

/** An explanation or a plan needs its finding, and a review has none to take. */
export function inputFitsJob(type: SandboxArguments["type"], hasFinding: boolean): boolean {
  return (type !== "security_review") === hasFinding;
}

export function parseArguments(argv: readonly string[]): SandboxArguments {
  if (argv.length !== 6) throw new Error("Unexpected arguments");
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = FLAGS[argv[i] ?? ""];
    if (!key || key in values) throw new Error("Unexpected arguments");
    values[key] = argv[i + 1] ?? "";
  }
  const parsed = ArgumentsSchema.safeParse(values);
  if (!parsed.success) throw new Error("Unexpected arguments");
  return parsed.data;
}
