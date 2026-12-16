import { IdempotencyKeySchema } from "./idempotency";

describe("IdempotencyKeySchema", () => {
  it("accepts a UUID and lowercases it", () => {
    expect(IdempotencyKeySchema.parse("3F2504E0-4F89-41D3-9A0C-0305E82C3301")).toBe(
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    );
  });

  it.each([
    undefined,
    "",
    "retry-1",
    " 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    // Node joins a repeated header with a comma.
    "3f2504e0-4f89-41d3-9a0c-0305e82c3301, 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  ])("refuses %p", (value) => {
    expect(IdempotencyKeySchema.safeParse(value).success).toBe(false);
  });
});
