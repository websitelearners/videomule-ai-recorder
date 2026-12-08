/**
 * POST the seed payload to VideoMule's seed endpoint through the logged-in browser
 * session. The endpoint is session-guarded (same NextAuth session as /api/upload), so
 * we call it via the context's APIRequestContext (browser.ts `authedRequest`) and the
 * session cookie attaches automatically — no Bearer token. The endpoint creates the
 * project, writes parts/steps/actions + the DRAFT scriptVersion, and returns the
 * /script URL.
 */

import type { APIRequestContext } from "playwright-core";
import { SeedResponseSchema, type SeedRequest, type SeedResponse } from "./types.js";

/** Path of the seed endpoint on the dashboard. */
const SEED_PATH = "/api/bridge/seed-project";

export async function seedProject(
  request: APIRequestContext,
  dashboardBaseUrl: string,
  payload: SeedRequest
): Promise<SeedResponse> {
  const url = `${dashboardBaseUrl.replace(/\/$/, "")}${SEED_PATH}`;
  const res = await request.post(url, {
    headers: { "content-type": "application/json" },
    data: payload,
  });

  if (!res.ok()) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Seed endpoint ${url} failed (HTTP ${res.status()}): ${detail.slice(0, 500)}` +
        (res.status() === 401 || res.status() === 403
          ? " — the VideoMule session may have expired; run the login tool again."
          : "")
    );
  }

  const json = await res.json().catch(() => {
    throw new Error("Seed endpoint returned a non-JSON response.");
  });
  const parsed = SeedResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `Seed endpoint returned an unexpected shape: ${parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`
    );
  }
  return parsed.data;
}
