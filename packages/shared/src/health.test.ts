import { HealthResponseSchema, ReadyResponseSchema } from "./health";

describe("HealthResponseSchema", () => {
  it("accepts an ok status", () => {
    expect(HealthResponseSchema.parse({ status: "ok" })).toEqual({ status: "ok" });
  });

  it.each([{}, { status: "down" }, { status: 1 }, null])("rejects %p", (input) => {
    expect(HealthResponseSchema.safeParse(input).success).toBe(false);
  });

  it("strips unknown keys", () => {
    expect(HealthResponseSchema.parse({ status: "ok", extra: true })).toEqual({ status: "ok" });
  });
});

describe("ReadyResponseSchema", () => {
  it("accepts ok and unavailable only, with no extra details", () => {
    expect(ReadyResponseSchema.parse({ status: "unavailable" })).toEqual({ status: "unavailable" });
    expect(ReadyResponseSchema.safeParse({ status: "down" }).success).toBe(false);
    expect(ReadyResponseSchema.safeParse({ status: "ok", error: "x" }).success).toBe(false);
  });
});
