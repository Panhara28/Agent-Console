import { hashRequest } from "./request-hash";

describe("hashRequest", () => {
  const base = hashRequest({ params: { id: "a" }, body: { x: 1, y: { b: 2, a: [1, 2] } } });

  it("ignores key order and undefined fields", () => {
    expect(
      hashRequest({ body: { y: { a: [1, 2], b: 2 }, x: 1, z: undefined }, params: { id: "a" } }),
    ).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["another route parameter", { params: { id: "b" }, body: { x: 1, y: { b: 2, a: [1, 2] } } }],
    ["another value", { params: { id: "a" }, body: { x: 2, y: { b: 2, a: [1, 2] } } }],
    ["another type", { params: { id: "a" }, body: { x: "1", y: { b: 2, a: [1, 2] } } }],
    ["another array order", { params: { id: "a" }, body: { x: 1, y: { b: 2, a: [2, 1] } } }],
    ["a value moved to the parameters", { params: { id: "a", x: 1 }, body: { y: {} } }],
  ])("changes with %s", (_name, input) => {
    expect(hashRequest(input)).not.toBe(base);
  });
});
