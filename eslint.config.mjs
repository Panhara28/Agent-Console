// Shared flat ESLint config for api, worker and shared. The web app extends eslint-config-next instead.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Logger and console method names checked by the "never log requests" rule (apps/api).
const LOG_METHODS = "/^(log|info|warn|error|debug|verbose|fatal|trace)$/";

export default tseslint.config(
  {
    ignores: [
      "**/src/generated/**",
      "**/dist/**",
      "**/.next/**",
      "**/coverage/**",
      "**/node_modules/**",
      "**/*.config.js",
      "**/*.config.cjs",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      "no-console": "error",
      "@typescript-eslint/no-explicit-any": "error",
      // NestJS modules are decorated empty classes by design.
      "@typescript-eslint/no-extraneous-class": ["error", { allowWithDecorator: true }],
    },
  },
  {
    // CLAUDE.md: no unsafe raw SQL in application code. Tests may build account-management
    // statements (CREATE USER, GRANT) whose identifiers can't be bound as parameters.
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name=/^\\$(query|execute)RawUnsafe$/]",
          message: "Unsafe raw SQL is not allowed; use $queryRaw/$executeRaw tagged templates.",
        },
        // Never log requests, responses, headers or cookies: they carry session tokens.
        {
          selector: `CallExpression[callee.property.name=${LOG_METHODS}] > Identifier.arguments[name=/^(req|request|res|response)$/]`,
          message: "Don't log request or response objects: they carry session cookies.",
        },
        {
          selector: `CallExpression[callee.property.name=${LOG_METHODS}] MemberExpression[property.name=/^(headers|rawHeaders|cookies|signedCookies)$/]`,
          message: "Don't log headers or cookies: they carry session tokens.",
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Prisma",
          property: "raw",
          message: "Prisma.raw builds unsafe SQL; use tagged templates.",
        },
      ],
    },
  },
);
