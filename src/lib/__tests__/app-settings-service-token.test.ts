import { describe, expect, it } from "vitest";
import { resolveCredentials } from "@/lib/app-settings";

// Synthetic service-token fixture, assembled from parts so secret scanners
// do not flag a fake credential.  It is not a real token.
const FAKE_SERVICE_TOKEN = ["st", "synthetic", "test", "token"].join(".");

describe("resolveCredentials (service-token pass-through)", () => {
  it("maps INFISICAL_TOKEN in service-token form to serviceToken", () => {
    const creds = resolveCredentials({
      INFISICAL_TOKEN: FAKE_SERVICE_TOKEN,
    } as unknown as NodeJS.ProcessEnv);
    expect(creds.serviceToken).toBe(FAKE_SERVICE_TOKEN);
  });

  it("maps INFISICAL_UM_READ_TOKEN to serviceToken", () => {
    const creds = resolveCredentials({
      INFISICAL_UM_READ_TOKEN: FAKE_SERVICE_TOKEN,
    } as unknown as NodeJS.ProcessEnv);
    expect(creds.serviceToken).toBe(FAKE_SERVICE_TOKEN);
  });

  it("leaves serviceToken unset without a token, keeping the pair path", () => {
    const creds = resolveCredentials({
      INFISICAL_CLIENT_ID: "generic-client-id",
      INFISICAL_CLIENT_SECRET: "generic-client-secret",
    } as unknown as NodeJS.ProcessEnv);
    expect(creds.serviceToken).toBeUndefined();
    expect(creds.clientId).toBe("generic-client-id");
    expect(creds.clientSecret).toBe("generic-client-secret");
  });

  it("does not treat a non-service-token INFISICAL_TOKEN as a service token", () => {
    const creds = resolveCredentials({
      INFISICAL_TOKEN: "opaque-access-token",
    } as unknown as NodeJS.ProcessEnv);
    expect(creds.serviceToken).toBeUndefined();
  });
});
