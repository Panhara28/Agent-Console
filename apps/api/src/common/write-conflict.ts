import { Prisma } from "../generated/prisma/client";

/**
 * Retries once on a MySQL deadlock or write conflict (Prisma P2034). On the retry, the losing
 * request sees the committed result of the winner.
 */
export async function retryOnWriteConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2034") {
      return run();
    }
    throw err;
  }
}
