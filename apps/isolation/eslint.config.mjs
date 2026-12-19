import base from "../../eslint.config.mjs";

export default [
  ...base,
  {
    // The test gateway's plain Node files (gateway/): they run in the gateway image as they are.
    files: ["gateway/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        Buffer: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
  },
];
