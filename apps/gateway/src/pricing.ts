import { type Model, MODEL_PRICES } from "./policy.js";

export interface TokenUsage {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** All money is in whole millionths of a dollar, always rounded up. */
export function costMicros(model: Model, usage: TokenUsage): number {
  const price = MODEL_PRICES[model];
  return Math.ceil(
    usage.input * price.input +
      usage.cacheWrite * price.cacheWrite +
      usage.cacheRead * price.cacheRead +
      usage.output * price.output,
  );
}

/** The most a request can cost: all input at the highest input price, and all output used. */
export function worstCaseMicros(model: Model, inputTokens: number, maxTokens: number): number {
  const { input, cacheWrite, output } = MODEL_PRICES[model];
  return Math.ceil(inputTokens * Math.max(input, cacheWrite) + maxTokens * output);
}

export const microsToUsd = (micros: number): number => Math.ceil(micros / 100) / 10_000;
