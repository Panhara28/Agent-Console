import { isFurtherAlong } from "./ci.event";

const at = (runAttempt: number, status: string, second: number) => ({
  runAttempt,
  status,
  githubUpdatedAt: new Date(second * 1000),
});

describe("isFurtherAlong", () => {
  it.each([
    ["the same state", at(1, "completed", 5), at(1, "completed", 5), false],
    ["progress", at(1, "queued", 5), at(1, "in_progress", 6), false],
    ["completion in the same second", at(1, "in_progress", 5), at(1, "completed", 5), false],
    ["a late in_progress in the same second", at(1, "completed", 5), at(1, "in_progress", 5), true],
    ["a late in_progress with a newer time", at(1, "completed", 5), at(1, "in_progress", 9), true],
    ["an older time", at(1, "in_progress", 6), at(1, "queued", 5), true],
    ["a re-run", at(1, "completed", 5), at(2, "queued", 5), false],
    ["a late event of an earlier attempt", at(2, "queued", 9), at(1, "completed", 10), true],
  ])("%s", (_name, stored, incoming, expected) => {
    expect(isFurtherAlong(stored, incoming)).toBe(expected);
  });
});
