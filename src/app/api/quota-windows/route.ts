import { NextRequest, NextResponse } from "next/server";

import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth";
import { isUsageReadAuthorized, resolveUsageReadToken } from "@/lib/ingest-auth";
import { loadResolvedProviderManifest } from "@/lib/provider-manifest";
import { loadLatestQuotaWindowEvents } from "@/lib/quota-events-loader";
import { prisma } from "@/lib/prisma";
import { CODECAPS_PUSH_MAX_ALERT_AGE_MS, codeCapsPushSourceInstanceId } from "@/lib/codecaps-push";
import { projectQuotaWindows } from "@/lib/quota-windows";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/quota-windows
 *
 * Latest remaining-percent quota windows for BotFleet skip-model routing.
 * Dual-auth: dashboard session cookie or USAGE_READ_TOKEN.
 *
 * Response fields are ADDITIVE ONLY -- the iOS app and BotFleet both read
 * `windows` and `skipModelTypes` and must keep working unchanged.  `windows[]`
 * gained `providerKey`, `providerLabel`, `via`, `reportedAt`, and `windowKey`,
 * and the body gained
 * `providerGroups` (one entry per provider, including the expected providers
 * that have reported nothing yet), and `quotaGroups` (merged windows with a
 * primary source plus per-source readings for the Agents dashboard).  `providerGroups[]` entries additionally
 * carry `sortOrder`, `iconHint`, and `terms` (optional, additive) sourced
 * from the backend provider-manifest (PROVIDER_MANIFEST_JSON Infisical knob
 * -- see src/lib/provider-manifest.ts).  Apps can render a provider with
 * zero hardcoded knowledge: the manifest makes the provider list, display
 * order, labels, icons, and quota terms fully backend-driven.
 *
 * Nothing was removed or renamed.
 */
export async function GET(request: NextRequest) {
  const hasDashboardSession = verifySessionToken(
    request.cookies.get(SESSION_COOKIE_NAME)?.value
  );

  if (!hasDashboardSession) {
    if (!resolveUsageReadToken()) {
      return NextResponse.json(
        { error: "Quota windows are not configured (set USAGE_READ_TOKEN in production)" },
        { status: 503 }
      );
    }
    if (!isUsageReadAuthorized(request)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const since = new Date(Date.now() - 14 * 86_400_000);
  const events = await loadLatestQuotaWindowEvents(since);

  // Resolve the backend manifest fresh per request -- it is an in-memory
  // read with no network hop (see AppSettingsService.get).
  const manifest = loadResolvedProviderManifest();

  // Every subscription provider posts `metricType: "quota"` with credits =
  // percent remaining, so no per-provider filter is needed here.
  const projected = projectQuotaWindows(events, new Date(), manifest);
  // CC-237 TEMPORARY read-path diagnostic (allowlisted flags only;
  // companion to logQuotaReadPathDiagnostics in quota-events-loader.ts).
  // projected = the series is in windows[]; emitted = it is also in
  // quotaGroups[], the surface clients consume.  Remove with the loader
  // line once the CC-237 step is named.
  for (const [series, windowName, groupKey] of [
    ["extra", "balance", "balance"],
    ["weekly", "weekly", "7d"],
  ] as const) {
    const inWindows = projected.windows.some(
      (w) => w.provider === "muse" && w.window === windowName,
    );
    const inGroups = (projected.quotaGroups ?? []).some(
      (g) =>
        g.provider === "muse" &&
        g.windows.some((w) => w.windowKey === groupKey),
    );
    console.log(
      `readpath diagnostics: series=${series}` +
        ` projected=${inWindows ? "yes" : "no"}` +
        ` emitted=${inGroups ? "yes" : "no"}`,
    );
  }
  const now = new Date();
  const alertsSince = new Date(now.getTime() - CODECAPS_PUSH_MAX_ALERT_AGE_MS);
  const alerts = await prisma.codeCapsPushAlert.findMany({
    where: { occurredAt: { gte: alertsSince, lte: now } },
    orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
    take: 50,
    select: {
      id: true,
      kind: true,
      providerKey: true,
      providerTitle: true,
      windowLabel: true,
      summary: true,
      occurredAt: true,
    },
  });
  const recentAlerts = alerts.map((alert) => {
    const sourceInstanceId = codeCapsPushSourceInstanceId(alert.id);
    return {
      id: alert.id,
      kind: alert.kind,
      providerKey: alert.providerKey,
      providerTitle: alert.providerTitle,
      windowLabel: alert.windowLabel,
      summary: alert.summary,
      occurredAt: alert.occurredAt.toISOString(),
      ...(sourceInstanceId ? { sourceInstanceId } : {}),
    };
  });
  const body = { ok: true as const, ...projected, alerts: recentAlerts };
  return NextResponse.json(body, {
    headers: {
      "cache-control": "no-store",
      "x-api-version": "1",
    },
  });
}
