const { octokitTransform, transformIgnorePatterns } = require("../jest-octokit.config");

/** @type {import('jest').Config} */
module.exports = {
  rootDir: "..",
  testEnvironment: "node",
  roots: ["<rootDir>/test"],
  testRegex: "\\.e2e-spec\\.ts$",
  setupFiles: ["<rootDir>/test/setup-env.ts"],
  transform: {
    "^.+\\.ts$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.json" }],
    ...octokitTransform,
  },
  transformIgnorePatterns,
  // CI runs e2e tests without building first, so map the shared package to its source.
  moduleNameMapper: {
    "^@agent-console/shared$": "<rootDir>/../../packages/shared/src",
    // worker.e2e-spec.ts runs the worker's sources, which import siblings with a .js extension.
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
};
