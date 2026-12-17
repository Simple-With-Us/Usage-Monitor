const config = {
  test: {
    environment: "node",
    include: [
      "scripts/__tests__/codex-collector-hub-token.test.mjs",
      "scripts/__tests__/deepseek-archive-decompress.test.mjs",
      "scripts/__tests__/kimi-zcode-telemetry.test.mjs",
      "scripts/__tests__/muse-code-usage-collector.test.mjs",
      "scripts/__tests__/muse-usage-collector.test.mjs",
      "scripts/__tests__/resolve-collector-token.test.mjs",
      "scripts/__tests__/transfer-muse-code-access-token-to-infisical.test.mjs",
      "scripts/__tests__/fleet-usage-collector-tokens.test.mjs",
    ],
  },
};

export default config;
