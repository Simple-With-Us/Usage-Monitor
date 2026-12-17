import { main } from "./hub.mjs";
import { applyDeliveryPolicy } from "./snapshot-config.mjs";

// The rollout defaults to one data policy regardless of injected overrides:
// Sentry-only metadata delivery.  An explicit UM-delivery snapshot opts this
// deployment out (UM-1706):  Usage Monitor then receives the full journal,
// and the sender's ledger overlap gate keeps the cash ledger single-count.
// UM delivery requires the unscoped ingest token from the same snapshot, so
// an opt-in without the token stays Sentry-only rather than starting a UM
// feed it cannot authenticate.  applyDeliveryPolicy also clears the flags
// the container image bakes into ENV, which would otherwise keep the UM
// sender disabled even for an opted-in deployment.
applyDeliveryPolicy(process.env);
delete process.env.INFISICAL_TOKEN;
let destinationValid = false;
try {
  const destination = new URL(process.env.SENTRY_OTLP_ENDPOINT);
  destinationValid = destination.protocol === "https:" && (destination.hostname === "sentry.io" || destination.hostname.endsWith(".sentry.io")) && /^\/api\/\d+\/integration\/otlp\/?$/.test(destination.pathname) && !destination.username && !destination.password && !destination.search && !destination.hash && /^[a-f0-9]+$/i.test(process.env.SENTRY_PUBLIC_KEY || "");
} catch { /* Fail closed without printing configuration values. */ }
if (!destinationValid) {
  console.error("Hub destination configuration is unavailable");
  process.exit(2);
}
try { await main(["--state-dir", "/data"]); }
catch { console.error("Hub startup failed"); process.exit(1); }
