const { octokitTransform, transformIgnorePatterns } = require("./jest-octokit.config");

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testRegex: "\\.spec\\.ts$",
  transform: {
    "^.+\\.ts$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.json" }],
    ...octokitTransform,
  },
  transformIgnorePatterns,
  // Use the shared package's source so tests don't depend on a prior build.
  moduleNameMapper: { "^@agent-console/shared$": "<rootDir>/../../packages/shared/src" },
};
