import type { PrismaService } from "../prisma/prisma.service";
import { IdempotencyService } from "./idempotency.service";

// The behaviour against a real database is in test/idempotency.e2e-spec.ts.
describe("IdempotencyService.run", () => {
  it.each([
    ["a missing parameter", {}],
    ["an undefined parameter", { id: undefined as unknown as string }],
    ["another parameter", { repositoryId: "a" }],
    ["an extra parameter", { id: "a", other: "b" }],
  ])("refuses %s before touching the database", async (_name, params) => {
    const $transaction = jest.fn();
    const service = new IdempotencyService({ $transaction } as unknown as PrismaService);
    const steps = { authorize: jest.fn(), apply: jest.fn() };
    await expect(
      service.run(
        { userId: "u", method: "POST", route: "/things/:id/start", key: "k", params, body: {} },
        steps,
      ),
    ).rejects.toThrow("don't match the route");
    expect($transaction).not.toHaveBeenCalled();
  });
});
