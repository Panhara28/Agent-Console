import { countJsonValues } from "./http.js";

const count = (json: string) => countJsonValues(Buffer.from(json));

describe("countJsonValues", () => {
  it("counts members and openings outside of strings", () => {
    expect(count("1")).toBe(1);
    expect(count('{"a":[1,2],"b":{}}')).toBe(6);
    expect(count('{"a":"[,,{\\"[,"}')).toBe(2);
    expect(count('["\\\\",1]')).toBe(3);
  });

  it("is never below the real number of values", () => {
    const real = (value: unknown): number =>
      typeof value === "object" && value !== null
        ? 1 + Object.values(value).reduce((sum: number, member) => sum + real(member), 0)
        : 1;
    for (const value of [
      [],
      [[]],
      { a: [{}, {}], b: "x,[" },
      [
        [1, 2],
        [3, [4, "\\"]],
      ],
    ]) {
      expect(count(JSON.stringify(value))).toBeGreaterThanOrEqual(real(value));
    }
  });
});
