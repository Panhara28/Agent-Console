// Octokit ships only ES modules. Node 22 loads them with require(), but Jest can't, so Jest
// compiles these packages to CommonJS. Everything else in node_modules is left alone.
const packages = [
  "@octokit/[^/]+",
  "content-type",
  "json-with-bigint",
  "toad-cache",
  "universal-github-app-jwt",
  "universal-user-agent",
].join("|");

module.exports = {
  octokitTransform: {
    [`/node_modules/(${packages})/.+\\.js$`]: [
      "ts-jest",
      {
        tsconfig: {
          allowJs: true,
          module: "commonjs",
          moduleResolution: "node10",
          target: "ES2023",
          esModuleInterop: true,
          isolatedModules: true,
        },
        diagnostics: false,
      },
    ],
  },
  // pnpm: node_modules/.pnpm/<package>@<version>/node_modules/<package>/...
  transformIgnorePatterns: [`/node_modules/(?!\\.pnpm/|(${packages})/)`],
};
