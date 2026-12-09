/**
 * Environment-driven config for the bridge.
 *
 * Auth is the user's VideoMule BROWSER SESSION (see browser.ts), not a token — so
 * there is no API token and no AWS/bucket config here. The video is uploaded through
 * the dashboard's own session-guarded presign route (s3.ts), which owns the bucket
 * and AWS credentials server-side. Config is just: where VideoMule is, an optional
 * org hint, and where aidemo lives (auto-installed into a managed cache if unset).
 */

export interface BridgeConfig {
  /** Path to the aidemo repo/checkout (so we can call its CLI). */
  aidemoDir: string;
  /** VideoMule dashboard base URL, e.g. https://app.videomule.ai. */
  videomuleBaseUrl: string;
  /**
   * Optional org OVERRIDE. Normally unset — the bridge discovers the org from the
   * logged-in VideoMule session (see discoverOrgSlug). Only set VIDEOMULE_ORG_SLUG
   * to force a specific org (e.g. a multi-org user who wants a non-default one).
   */
  orgSlug?: string;
  /**
   * Optional default credentials for a GATED demo-target site (TARGET_SITE_EMAIL /
   * TARGET_SITE_PASSWORD). When set, probe_selectors and record_and_seed use them
   * automatically whenever the caller omits credentials — so the agent never has
   * to handle a password in chat. Never logged.
   */
  targetEmail?: string;
  targetPassword?: string;
}

/**
 * Read an env var, treating as UNSET: missing, empty/whitespace, AND an
 * unresolved config placeholder like `${user_config.aidemo_dir}`. Some hosts
 * pass the literal `${...}` string (not an empty value) when an optional config
 * field is left blank — without this guard that literal is truthy and gets used
 * as a bogus path/URL.
 */
function cleanEnv(name: string): string | undefined {
  const v = process.env[name]?.trim();
  if (!v) return undefined;
  if (/^\$\{.*\}$/.test(v)) return undefined; // unresolved ${user_config.*}
  return v;
}

function firstEnv(...names: string[]): string | undefined {
  for (const n of names) {
    const v = cleanEnv(n);
    if (v) return v;
  }
  return undefined;
}

import { homedir } from "node:os";
import { join } from "node:path";

/** Pinned, known-good aidemo. Bump deliberately after testing a newer release. */
export const AIDEMO_PACKAGE = "@tandryukha/aidemo@0.20.6";

/** Managed cache the recorder installs aidemo into when AIDEMO_DIR is unset/missing. */
export const AIDEMO_CACHE_DIR = join(homedir(), ".videomule-recorder", "aidemo");

export function loadConfig(): BridgeConfig {
  return {
    // Where aidemo lives on this machine. Set AIDEMO_DIR to use your own aidemo
    // checkout; otherwise the recorder auto-installs a pinned aidemo into the
    // managed cache (~/.videomule-recorder/aidemo) on first run.
    aidemoDir: cleanEnv("AIDEMO_DIR") || AIDEMO_CACHE_DIR,
    // The VideoMule dashboard. Override per-install with VIDEOMULE_DASHBOARD_URL.
    videomuleBaseUrl:
      cleanEnv("VIDEOMULE_DASHBOARD_URL") || "https://app.videomule.ai",
    orgSlug: firstEnv("VIDEOMULE_ORG_SLUG"),
    // Default target-site login for gated demos — lets the user set credentials
    // ONCE at install time so they never pass through the chat/agent.
    targetEmail: cleanEnv("TARGET_SITE_EMAIL"),
    targetPassword: cleanEnv("TARGET_SITE_PASSWORD"),
  };
}
