/**
 * Persistent Chrome session for authenticating to VideoMule.
 *
 * This is the bridge's AUTH carrier, not its recorder — aidemo owns the recording
 * browser. Here we keep a single persistent Playwright context whose profile holds
 * the VideoMule login (NextAuth database session cookie `authjs.session-token`). The
 * user logs in once via `ensureLoggedIn`; the session persists in `userDataDir` across
 * runs. We then reach VideoMule's session-guarded routes (`/api/upload`, the seed
 * route) through the context's own `request` (an APIRequestContext bound to the
 * context's cookies) — so the session cookie attaches automatically and we never read
 * it out or touch AWS/API-key credentials.
 *
 * Launch hardening: crash-bubble suppression, stale-lock clearing, system-Chrome
 * fallback, and an optional outer HTTP Basic Auth gate.
 */

import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  chromium,
  type BrowserContext,
  type Page,
  type APIRequestContext,
} from "playwright-core";
import { log } from "./log.js";

/**
 * Env read that treats missing, empty, AND an unresolved manifest placeholder
 * (`${user_config.xxx}`, which Claude Desktop passes for blank optional fields)
 * as UNSET — so a blank login/email/profile field doesn't become a bogus value.
 */
function cleanEnv(name: string): string | undefined {
  const v = process.env[name]?.trim();
  if (!v || /^\$\{.*\}$/.test(v)) return undefined;
  return v;
}

/** Where the persistent Chrome profile (VideoMule login) lives. */
const USER_DATA_DIR =
  cleanEnv("VIDEOMULE_USER_DATA_DIR") ||
  path.join(os.homedir(), ".videomule-recorder", "chrome-profile");

/**
 * Where the persistent TARGET-site profile lives (demo-site logins via the
 * target_login tool). Separate from the VideoMule profile so the two sessions
 * can never collide. Holds browser sessions only — never credentials.
 */
const TARGET_USER_DATA_DIR =
  cleanEnv("VIDEOMULE_TARGET_USER_DATA_DIR") ||
  path.join(os.homedir(), ".videomule-recorder", "target-profile");

let contextPromise: Promise<BrowserContext> | null = null;
let targetContextPromise: Promise<BrowserContext> | null = null;

const LAUNCH_ARGS = [
  "--no-first-run",
  "--no-default-browser-check",
  "--hide-crash-restore-bubble",
  "--disable-session-crashed-bubble",
  "--disable-infobars",
  "--disable-save-password-bubble",
  "--disable-features=TranslateUI,PasswordManager,AutofillServerCommunication",
];

/** Treat `/login|/signin|/sign-in|/auth` as an unauthenticated route. */
const AUTH_ROUTE = /\/(login|signin|sign-in|sign_in|auth)\b/i;

/** Rewrite the profile's "did not exit cleanly" flags so no restore bubble appears. */
function clearCrashedExitFlags(dir = USER_DATA_DIR): void {
  for (const rel of ["Default/Preferences", "Preferences"]) {
    const file = path.join(dir, rel);
    if (!existsSync(file)) continue;
    try {
      const prefs = JSON.parse(readFileSync(file, "utf8"));
      prefs.profile = {
        ...prefs.profile,
        exit_type: "Normal",
        exited_cleanly: true,
        password_manager_enabled: false,
      };
      prefs.credentials_enable_service = false;
      writeFileSync(file, JSON.stringify(prefs), "utf8");
    } catch (err) {
      log(`could not update prefs in ${rel} (ignored): ${(err as Error).message}`);
    }
  }
}

/** The pid that owns Chrome's SingletonLock symlink, or null. */
function profileOwnerPid(dir = USER_DATA_DIR): number | null {
  try {
    const target = readlinkSync(path.join(dir, "SingletonLock"));
    const pid = Number(target.slice(target.lastIndexOf("-") + 1));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True when `pid` is one of OUR OWN orphaned Chromes — a Playwright/bridge browser
 * launched against THIS profile dir (`--user-data-dir=<dir>`) that outlived its run.
 * We match on the command line so we never mistake the user's real Chrome (which
 * uses its own default profile) for something we're allowed to kill.
 */
function isOwnOrphanedChrome(pid: number, dir: string): boolean {
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    });
    // Our profile dir in --user-data-dir is the signature of a bridge-launched Chrome.
    return cmd.includes(`--user-data-dir=${dir}`);
  } catch {
    // ps failed (pid gone, or not permitted) — treat as "not ours" and stay safe.
    return false;
  }
}

/**
 * Remove singleton locks so Chrome can launch. If the profile's owner PID is dead,
 * the lock is stale — clear it. If it's alive AND it's one of our own orphaned
 * Chromes (same `--user-data-dir`), reap it and clear the lock so `login` recovers
 * on its own. Only refuse when a live process we don't recognize owns the profile.
 */
function clearStaleProfileLock(dir = USER_DATA_DIR): void {
  const owner = profileOwnerPid(dir);
  if (owner !== null && isAlive(owner)) {
    if (isOwnOrphanedChrome(owner, dir)) {
      log(`reaping our orphaned Chrome (pid ${owner}) holding ${dir}`);
      try {
        process.kill(owner, "SIGKILL");
      } catch (err) {
        log(`could not kill orphaned Chrome ${owner}: ${(err as Error).message}`);
      }
      // Give the OS a beat to release the lock file before we remove it.
      waitForPidExit(owner);
    } else {
      throw new Error(
        `Chrome profile ${dir} is already in use by live process ${owner}. ` +
          `Close that browser (or the other bridge process) before logging in again.`
      );
    }
  }
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      rmSync(path.join(dir, name), { force: true });
    } catch (err) {
      log(`could not remove ${name}: ${(err as Error).message}`);
    }
  }
}

/** Busy-wait briefly (≤2s) for a killed pid to actually exit, so its lock frees. */
function waitForPidExit(pid: number, timeoutMs = 2000): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    // Tiny synchronous sleep via a blocking no-op; avoids pulling in async here.
    try {
      execFileSync("sleep", ["0.05"]);
    } catch {
      return;
    }
  }
}

/** Bundled Chromium if present, else system Chrome; honor VIDEOMULE_CHROME_CHANNEL. */
function resolveChannel(): string | undefined {
  const explicit = cleanEnv("VIDEOMULE_CHROME_CHANNEL");
  if (explicit !== undefined) return explicit || undefined;
  try {
    const bundled = chromium.executablePath();
    const appBundle = bundled.includes(".app/")
      ? bundled.slice(0, bundled.indexOf(".app/") + 4)
      : bundled;
    if (existsSync(bundled) || existsSync(appBundle)) return undefined;
  } catch {
    /* no bundled browser registered */
  }
  log("bundled Chromium not found; falling back to system Chrome (channel: chrome)");
  return "chrome";
}

/** Outer HTTP Basic Auth gate (e.g. staging), separate from the VideoMule app login. */
function basicAuthCredentials(): { username: string; password: string } | undefined {
  const username = cleanEnv("VIDEOMULE_BASIC_AUTH_USER");
  const password = cleanEnv("VIDEOMULE_BASIC_AUTH_PASS");
  return username && password ? { username, password } : undefined;
}

/** Launch a persistent Chrome on `dir` with the shared hardening (locks, flags, args). */
async function launchProfileContext(
  dir: string,
  opts: { headless?: boolean } = {}
): Promise<BrowserContext> {
  const channel = resolveChannel();
  clearStaleProfileLock(dir);
  clearCrashedExitFlags(dir);
  log(
    `launching persistent Chrome (profile: ${dir}` +
      (channel ? `, channel: ${channel}` : "") +
      ")"
  );
  return chromium.launchPersistentContext(dir, {
    headless: opts.headless ?? false,
    viewport: null,
    channel,
    httpCredentials: basicAuthCredentials(),
    args: LAUNCH_ARGS,
  });
}

/** Get (or lazily create) the shared persistent context holding the VideoMule session. */
export async function getContext(): Promise<BrowserContext> {
  if (!contextPromise) {
    const pending = (async () => {
      const ctx = await launchProfileContext(USER_DATA_DIR);
      ctx.on("close", () => {
        contextPromise = null;
      });
      return ctx;
    })();
    pending.catch(() => {
      if (contextPromise === pending) contextPromise = null;
    });
    contextPromise = pending;
  }
  return contextPromise;
}

/**
 * Get (or lazily create) the persistent context holding TARGET-site sessions
 * (the window target_login opens). Stays open across tool calls — the user can
 * finish signing in after the call returns, exactly like the VideoMule login.
 */
async function getTargetContext(): Promise<BrowserContext> {
  if (!targetContextPromise) {
    const pending = (async () => {
      const ctx = await launchProfileContext(TARGET_USER_DATA_DIR);
      ctx.on("close", () => {
        targetContextPromise = null;
      });
      return ctx;
    })();
    pending.catch(() => {
      if (targetContextPromise === pending) targetContextPromise = null;
    });
    targetContextPromise = pending;
  }
  return targetContextPromise;
}

async function getPage(): Promise<Page> {
  const ctx = await getContext();
  const existing = ctx.pages()[0];
  if (existing && !existing.isClosed()) return existing;
  return ctx.newPage();
}

export interface LoginResult {
  loggedIn: boolean;
  currentUrl: string;
  message: string;
}

/**
 * Ensure a VideoMule session exists in the persistent profile. Short-circuits if the
 * dashboard loads without redirecting to an auth route. Optionally automates the
 * React sign-in form from args/env; otherwise holds the window open `waitMs` for a
 * manual login.
 */
export async function ensureLoggedIn(
  dashboardBaseUrl: string,
  opts: { email?: string; password?: string; waitMs?: number } = {}
): Promise<LoginResult> {
  const page = await getPage();
  log("opening VideoMule for login");
  await page.goto(dashboardBaseUrl, { waitUntil: "domcontentloaded" });
  if (!AUTH_ROUTE.test(page.url())) {
    return {
      loggedIn: true,
      currentUrl: page.url(),
      message: "A VideoMule session is already active (reused from the saved profile).",
    };
  }

  const email = opts.email || cleanEnv("VIDEOMULE_LOGIN_EMAIL");
  const password = opts.password || cleanEnv("VIDEOMULE_LOGIN_PASSWORD");
  if (email && password) {
    log("attempting automated VideoMule login");
    try {
      const emailInput = page
        .locator(
          'input[type="email"], input[name="email"], input[name*="email" i], input[autocomplete="username"]'
        )
        .first();
      await emailInput.click();
      await emailInput.type(email, { delay: 25 });
      const passwordInput = page
        .locator('input[type="password"], input[autocomplete="current-password"]')
        .first();
      await passwordInput.click();
      await passwordInput.type(password, { delay: 25 });
      await Promise.all([
        page
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 })
          .catch(() => undefined),
        passwordInput.press("Enter"),
      ]);
      await page.waitForTimeout(1500);
      await page.keyboard.press("Escape").catch(() => undefined);
    } catch (err) {
      log(`automated login failed: ${(err as Error).message}`);
    }
  } else if (opts.waitMs && opts.waitMs > 0) {
    await page.waitForTimeout(opts.waitMs);
  }

  const loggedIn = !AUTH_ROUTE.test(page.url());
  return {
    loggedIn,
    currentUrl: page.url(),
    message: loggedIn
      ? "A VideoMule session appears active."
      : "Please log in to VideoMule in the opened browser window, then try again.",
  };
}

/** Pull an `/org/<slug>/…` slug out of a dashboard URL, or null. */
function slugFromUrl(url: string): string | null {
  const m = url.match(/\/org\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]!) : null;
}

/**
 * Discover the user's org slug from their logged-in VideoMule session — no config
 * needed. First honors an explicit `preferred` slug (e.g. VIDEOMULE_ORG_SLUG if a
 * user set one); otherwise reads it from the session: if the dashboard already shows
 * an `/org/<slug>/…` page, use that; else open the org picker (`/org`) and take the
 * first org link. Throws a clear message if not logged in or no org is found.
 */
export async function discoverOrgSlug(
  dashboardBaseUrl: string,
  preferred?: string
): Promise<string> {
  if (preferred?.trim()) return preferred.trim();

  const page = await getPage();
  const base = dashboardBaseUrl.replace(/\/$/, "");
  await page.goto(base, { waitUntil: "domcontentloaded" });
  if (AUTH_ROUTE.test(page.url())) {
    throw new Error(
      "No active VideoMule session. Run the `login` tool (or sign in in the open window) first."
    );
  }

  // Already on an org-scoped page? Use its slug.
  const here = slugFromUrl(page.url());
  if (here) return here;

  // Otherwise read the org picker's links (/org/<slug>/…).
  await page.goto(`${base}/org`, { waitUntil: "domcontentloaded" });
  const afterNav = slugFromUrl(page.url());
  if (afterNav) return afterNav; // single-org accounts may redirect straight in
  const href = await page
    .locator('a[href*="/org/"]')
    .first()
    .getAttribute("href")
    .catch(() => null);
  const slug = href ? slugFromUrl(href) : null;
  if (!slug) {
    throw new Error(
      "Couldn't determine your VideoMule organization from the session. " +
        "Open the dashboard and select an organization, then try again."
    );
  }
  return slug;
}

/**
 * An APIRequestContext bound to the logged-in context's cookies, with the
 * `organizationSlug` cookie primed. Use it to call VideoMule's session-guarded routes
 * (`/api/upload`, the seed route) — the `authjs.session-token` cookie attaches
 * automatically, so no token/AWS credential is needed.
 *
 * The seed route resolves the org from the `organizationSlug` cookie, which the
 * dashboard middleware ONLY sets while navigating an `/org/<slug>/...` path. We land
 * on that page first to prime the cookie — otherwise the seed returns 400 "Missing
 * organization context".
 */
export async function authedRequest(
  dashboardBaseUrl: string,
  orgSlug: string
): Promise<APIRequestContext> {
  const page = await getPage();
  const base = dashboardBaseUrl.replace(/\/$/, "");
  await page.goto(`${base}/org/${orgSlug}/projects`, { waitUntil: "domcontentloaded" });
  if (AUTH_ROUTE.test(page.url())) {
    throw new Error(
      "No active VideoMule session. Run the `login` tool (or sign in in the open window) first."
    );
  }
  const ctx = await getContext();
  return ctx.request;
}

export interface TargetLoginResult {
  loggedIn: boolean;
  storageStatePath?: string;
  message: string;
}

/**
 * Log into the TARGET site being recorded (not VideoMule) and export a Playwright
 * storageState to `storageStatePath`, which aidemo seeds via `setup.storageState`
 * before the take — so the recording runs as the logged-in user.
 *
 * Uses a SEPARATE ephemeral context (its own temp profile), never the VideoMule
 * session context, so the two logins can't collide. Tries a generic email/username
 * + password + submit form; if the form is multi-step / SSO / 2FA, it returns
 * loggedIn:false so the caller can fall back to a manual login. Credentials are
 * never logged.
 */
/**
 * Get `page` onto a page that actually has a login form. Tries, in order: an
 * on-page "Sign in"/"Log in" link, then conventional paths (/login, /signin,
 * /sign-in, /auth/login) under the target origin. Returns once the email field
 * appears, or gives up (the caller's click will then surface a clear timeout).
 */
async function gotoLoginPage(
  page: Page,
  url: string,
  emailSelector: string
): Promise<void> {
  const emailInput = page.locator(emailSelector).first();

  // 1) A visible sign-in / log-in link on the current page.
  const link = page.locator(SIGNIN_LINK_SELECTOR).first();
  if (await link.isVisible().catch(() => false)) {
    await Promise.all([
      page.waitForLoadState("domcontentloaded").catch(() => undefined),
      link.click({ timeout: 10_000 }).catch(() => undefined),
    ]);
    if (await emailInput.isVisible().catch(() => false)) return;
  }

  // 2) Conventional login paths under the same origin.
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return;
  }
  for (const p of ["/login", "/signin", "/sign-in", "/auth/login", "/account/login"]) {
    await page.goto(origin + p, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    if (await emailInput.isVisible().catch(() => false)) return;
  }
}

/** Generic selectors for a visible "Sign in"/"Log in" call-to-action. */
const SIGNIN_LINK_SELECTOR =
  'a:has-text("Sign in"), a:has-text("Sign In"), a:has-text("Log in"), ' +
  'a:has-text("Login"), button:has-text("Sign in"), button:has-text("Log in")';

/** Generic selectors for the email/username field of a login form. */
const EMAIL_SELECTOR =
  'input[type="email"], input[name="email"], input[name="username"], ' +
  'input[name*="email" i], input[name*="user" i], input[autocomplete="username"]';

/**
 * Drive a generic email+password+submit login form on `page`. Finds the form
 * (following a "Sign in" link / conventional /login path if needed), types the
 * credentials, submits, and waits for the navigation to settle. Throws when the
 * form can't be driven (multi-step, SSO, 2FA) so callers can fall back to a
 * manual login. Credentials are never logged.
 */
async function fillLoginForm(
  page: Page,
  url: string,
  email: string,
  password: string
): Promise<void> {
  // The given URL is often a marketing homepage with no login form. If no
  // email field is visible, follow a "Sign in"/"Log in" link (or try a
  // conventional /login path) before giving up as multi-step/SSO.
  const emailInput = page.locator(EMAIL_SELECTOR).first();
  if (!(await emailInput.isVisible().catch(() => false))) {
    await gotoLoginPage(page, url, EMAIL_SELECTOR);
  }
  // SPA login forms finish wiring their JS handlers AFTER domcontentloaded —
  // interacting too early makes fill/click race and the submit silently no-op.
  // Wait for the field to be actually ready, and let the page settle, first.
  await emailInput.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  // fill() (not type()) sets the value AND dispatches the input/change events
  // JS-driven forms listen for, so client-side validation sees the value.
  await emailInput.fill(email, { timeout: 10_000 });

  const passwordInput = page
    .locator('input[type="password"], input[autocomplete="current-password"]')
    .first();
  // If the password field isn't present yet, this is likely a multi-step/SSO
  // form — bail to manual login rather than guessing.
  await passwordInput.fill(password, { timeout: 10_000 });

  // Submit by CLICKING the submit button — pressing Enter is a no-op on forms
  // whose inputs aren't a native <form> wired for Enter (a common SPA pattern).
  // Fall back to Enter only if no submit button is found.
  const submitButton = page
    .locator(
      'button[type="submit"], input[type="submit"], ' +
        'button:has-text("Sign in"), button:has-text("Sign In"), ' +
        'button:has-text("Log in"), button:has-text("Login"), ' +
        'button:has-text("Continue")'
    )
    .first();
  const navAway = page
    .waitForURL((u) => !AUTH_ROUTE.test(u.toString()), { timeout: 30_000 })
    .catch(() => undefined);
  if (await submitButton.isVisible().catch(() => false)) {
    await Promise.all([navAway, submitButton.click({ timeout: 10_000 }).catch(() => undefined)]);
  } else {
    await Promise.all([navAway, passwordInput.press("Enter").catch(() => undefined)]);
  }
  await page.waitForTimeout(1500);

  // Did the submit actually take us off the login? If a login form or an
  // auth-route URL is still here, the sign-in did NOT succeed (wrong creds, a
  // multi-step/SSO form, or a captcha). Throw so the caller degrades to manual
  // instead of reporting a false success.
  const emailStillThere = await page
    .locator(EMAIL_SELECTOR)
    .first()
    .isVisible()
    .catch(() => false);
  const pwStillThere = await passwordInput.isVisible().catch(() => false);
  if (emailStillThere || pwStillThere || AUTH_ROUTE.test(page.url())) {
    throw new Error(
      "automated sign-in did not complete — the login form is still showing " +
        "(likely multi-step, SSO, a captcha, or rejected credentials)"
    );
  }
}

export async function targetLogin(opts: {
  url: string;
  email: string;
  password: string;
  storageStatePath: string;
  headed?: boolean;
}): Promise<TargetLoginResult> {
  const channel = resolveChannel();
  const browser = await chromium.launch({ channel, headless: opts.headed !== true });
  try {
    const context = await browser.newContext({
      httpCredentials: basicAuthCredentials(),
    });
    const page = await context.newPage();
    log(`opening target site for login: ${opts.url}`);
    await page.goto(opts.url, { waitUntil: "domcontentloaded" });

    try {
      await fillLoginForm(page, opts.url, opts.email, opts.password);
    } catch (err) {
      await browser.close();
      return {
        loggedIn: false,
        message:
          "Could not complete an automated login on the target site (it may be " +
          "multi-step, SSO, or 2FA). " +
          `${(err as Error).message}. Log in manually or supply a storageState.`,
      };
    }

    // Export the authenticated session for aidemo to seed.
    await context.storageState({ path: opts.storageStatePath });
    const finalUrl = page.url();
    await browser.close();
    return {
      loggedIn: true,
      storageStatePath: opts.storageStatePath,
      message: `Captured target-site session (now at ${finalUrl}).`,
    };
  } catch (err) {
    await browser.close().catch(() => undefined);
    return {
      loggedIn: false,
      message: `target login failed: ${(err as Error).message}`,
    };
  }
}

/**
 * Cookie names that are analytics / CDN / consent noise, NOT an auth session —
 * matched as a case-insensitive substring. Site-agnostic: anything NOT matching
 * (a session/auth/JWT cookie) is treated as a real signed-in session.
 */
const TRACKING_COOKIE =
  /(^__cf_bm$|^cf_clearance$|__stripe|_fbp|_fbc|^_ga|^_gid$|^_gat|__dpl|_hjSession|^ajs_|amplitude|^mp_|optimizely|intercom|__hstc|hubspotutk|_clck|_clsk|^_uetsid|^_uetvid)/i;

/** localStorage key/value shapes that indicate an auth session (site-agnostic). */
const AUTH_STORAGE_KEY =
  /auth|token|session|sb-.*-auth|supabase|firebase|clerk|jwt|access[_-]?token|id[_-]?token|refresh[_-]?token/i;
/** Analytics/referrer localStorage keys that look auth-ish but aren't. */
const NON_AUTH_STORAGE_KEY = /referrer|_ga|analytics|gtm|utm|lastExternal/i;
/** A JWT or a JSON blob carrying an access/session token. */
const AUTH_VALUE = /^ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]/;

/**
 * Positive proof of an authenticated session in `ctx` for `url`'s origin. Checks
 * BOTH cookies (non-tracking cookie present) AND localStorage (an auth/JWT token),
 * because modern SPA auth — Supabase, Firebase, Auth0, Clerk, many JWT setups —
 * keeps the session in localStorage, not a cookie. This is the authoritative
 * signal — "no login form on screen" is NOT proof of a session (an app route or
 * error page also has no form). Errs toward false (a false negative just prompts
 * another sign-in; a false positive breaks the recording).
 *
 * Pass `page` (already on the target origin) to avoid an extra navigation.
 */
async function hasTargetSession(
  ctx: BrowserContext,
  url: string,
  page?: Page
): Promise<boolean> {
  try {
    const cookies = await ctx.cookies(url);
    if (cookies.some((c) => c.name && !TRACKING_COOKIE.test(c.name))) return true;
  } catch {
    /* fall through to localStorage */
  }
  // localStorage lives per-origin and needs a page on that origin to read.
  let probe = page;
  let madeProbe = false;
  try {
    const origin = new URL(url).origin;
    if (!probe || !probe.url().startsWith(origin)) {
      probe = await ctx.newPage();
      madeProbe = true;
      await probe.goto(origin + "/", { waitUntil: "domcontentloaded", timeout: 15_000 });
    }
    const entries: Array<[string, string]> = await probe.evaluate(() => {
      try {
        const ls = (globalThis as unknown as {
          localStorage?: { length: number; key(i: number): string | null; getItem(k: string): string | null };
        }).localStorage;
        if (!ls) return [];
        const out: Array<[string, string]> = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k) out.push([k, ls.getItem(k) ?? ""]);
        }
        return out;
      } catch {
        return [];
      }
    });
    return entries.some(
      ([k, v]) =>
        !NON_AUTH_STORAGE_KEY.test(k) && (AUTH_STORAGE_KEY.test(k) || AUTH_VALUE.test(v))
    );
  } catch {
    return false;
  } finally {
    if (madeProbe && probe) await probe.close().catch(() => undefined);
  }
}

/**
 * Open the TARGET site in the persistent target profile and establish a
 * signed-in session that probes/recordings reuse. Three credential paths, in
 * priority order:
 *   1. opts.email/password — credentials the USER explicitly provided (the
 *      recorder types them into its own window locally; used once, NOT stored).
 *   2. TARGET_SITE_EMAIL/PASSWORD env — pre-configured automation.
 *   3. Manual — the window stays open after this returns (the context is a
 *      cached singleton); the user signs in themselves, then a later call
 *      confirms. Only the browser session persists — never a password.
 */
export async function openTargetLogin(opts: {
  url: string;
  waitSeconds?: number;
  email?: string;
  password?: string;
}): Promise<LoginResult> {
  const ctx = await getTargetContext();
  const existing = ctx.pages()[0];
  const page = existing && !existing.isClosed() ? existing : await ctx.newPage();
  await page.bringToFront().catch(() => undefined);

  const loginFormVisible = async (): Promise<boolean> => {
    const emailVisible = await page
      .locator(EMAIL_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false);
    const pwVisible = await page
      .locator('input[type="password"]')
      .first()
      .isVisible()
      .catch(() => false);
    return emailVisible || pwVisible;
  };

  // A page with a visible "Sign in" CTA is NOT signed in even without a login
  // form — this catches public marketing homepages that would otherwise read
  // as "already signed in".
  const needsLogin = async (): Promise<boolean> => {
    if (await loginFormVisible()) return true;
    if (AUTH_ROUTE.test(page.url())) return true;
    return page
      .locator(SIGNIN_LINK_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false);
  };

  // Navigate ONLY when it can't interrupt the user: a fresh/foreign page, or a
  // same-origin page with no login form on screen. If a login form is visible,
  // the user may be mid-sign-in — never reload over their typing.
  let sameOrigin = false;
  try {
    sameOrigin = new URL(page.url()).origin === new URL(opts.url).origin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin || !(await loginFormVisible())) {
    await page.goto(opts.url, { waitUntil: "domcontentloaded" });
  }

  // Automated fill: user-provided credentials first, then env. Typed into the
  // recorder's own window locally; used once, never stored. Failure falls
  // through to manual sign-in.
  const email = opts.email || cleanEnv("TARGET_SITE_EMAIL");
  const password = opts.password || cleanEnv("TARGET_SITE_PASSWORD");
  if ((await needsLogin()) && email && password) {
    try {
      await fillLoginForm(page, opts.url, email, password);
    } catch (err) {
      log(`automated target login failed, falling back to manual: ${(err as Error).message}`);
    }
  }

  // Poll briefly (if asked) for a manual sign-in to complete. Clamped: long
  // blocking waits get killed by MCP clients — return and re-check instead.
  const waitMs = Math.min(60, opts.waitSeconds ?? 0) * 1000;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && (await needsLogin())) {
    await page.waitForTimeout(2000);
  }

  // Final verdict. If we're sitting on a login-ish URL with NO form visible
  // (some sites serve /login even to authenticated users), re-check at the
  // origin root instead — a signed-in user stays signed in there, a signed-out
  // one shows the Sign-in CTA. Never navigates while a form is on screen, so a
  // mid-sign-in user is never interrupted.
  if (AUTH_ROUTE.test(page.url()) && !(await loginFormVisible())) {
    try {
      const origin = new URL(opts.url).origin;
      await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    } catch {
      /* keep the current page for the verdict */
    }
  }

  // Verdict needs POSITIVE proof — a real session, in cookies OR localStorage
  // (modern SPA auth like Supabase keeps it in localStorage) — AND no login form
  // on screen. "Form gone" alone is not success: auto-fill can land on an app
  // route (/new) without authenticating. Reuse `page` (already on the origin).
  const loggedIn = (await hasTargetSession(ctx, opts.url, page)) && !(await needsLogin());
  return {
    loggedIn,
    currentUrl: page.url(),
    message: loggedIn
      ? "Target-site session is active and persists in the recorder's profile. " +
        "probe_selectors and record_and_seed will reuse it automatically — no credentials needed."
      : "Not signed in yet. The sign-in must happen in the Chrome window the RECORDER opened — " +
        "a plain window with a 'Chrome is being controlled by automated test software' banner. " +
        "Signing in to the user's regular browser does NOT carry over. If you gave me the site " +
        "login and it still shows signed-out, the site's sign-in is likely multi-step, Google/SSO, " +
        "or needs a code — just have the user sign in themselves in that window. It stays open and " +
        "is safe to type into (re-checks won't reload it). WAIT for the user to say they've signed " +
        "in, then call target_login ONCE to confirm — don't poll while they type.",
  };
}

/**
 * Export the persistent target-profile session as a storageState JSON so probes
 * and recordings run as the signed-in user. Uses the live context when open;
 * otherwise, if the profile exists on disk, launches it headless just long
 * enough to export. Returns false when no target session has ever been created.
 */
export async function exportTargetState(statePath: string, targetUrl?: string): Promise<boolean> {
  const warnIfAnon = async (ctx: BrowserContext) => {
    if (targetUrl && !(await hasTargetSession(ctx, targetUrl))) {
      log(
        "target profile has no signed-in session for this site (only tracking cookies) — " +
          "the recording will run as an anonymous visitor. Run target_login first."
      );
    }
  };
  if (targetContextPromise) {
    const ctx = await targetContextPromise;
    await warnIfAnon(ctx);
    await ctx.storageState({ path: statePath });
    return true;
  }
  if (!existsSync(TARGET_USER_DATA_DIR)) return false;
  const ctx = await launchProfileContext(TARGET_USER_DATA_DIR, { headless: true });
  try {
    await warnIfAnon(ctx);
    await ctx.storageState({ path: statePath });
  } finally {
    await ctx.close().catch(() => undefined);
  }
  return true;
}

/** A simple action to perform while probing (a subset of aidemo's action ops). */
export interface ProbeAction {
  op: "goto" | "click" | "type" | "press" | "hover" | "scrollTo" | "wait";
  /** Selector for click/type/hover/scrollTo; url for goto; key for press; ms for wait. */
  target?: string;
  url?: string;
  text?: string;
  key?: string;
  ms?: number;
}

/** One interactive element the probe scan found (same shape as aidemo inspect). */
export interface ProbeElement {
  role: string;
  name: string;
  selector: string;
}

export interface ProbeResult {
  url: string;
  headings: string[];
  elements: ProbeElement[];
  /** Non-fatal notes (an action that couldn't complete, etc.). */
  notes: string[];
}

/**
 * Reveal the selectors that only appear AFTER interacting with a gated app.
 * Opens the target in an ephemeral logged-in context (via email/password or a
 * storageState), performs `actions` in order (e.g. click "Choose avatar"), then
 * scans the now-unlocked DOM for interactive elements — returning real selectors
 * the agent can author `click`/`type` actions against. This is how the agent
 * builds a DEEP flow for a progressive app without any general browser tool.
 */
export async function probePageSelectors(opts: {
  url: string;
  actions?: ProbeAction[];
  email?: string;
  password?: string;
  storageStatePath?: string;
  maxElements?: number;
  headed?: boolean;
}): Promise<ProbeResult> {
  const notes: string[] = [];
  const channel = resolveChannel();
  const browser = await chromium.launch({ channel, headless: opts.headed !== true });
  try {
    // If creds given and no storageState, log in first to capture a session.
    let storageState = opts.storageStatePath;
    if (opts.email && opts.password && !storageState) {
      const tmp = `${process.env.TMPDIR ?? "/tmp"}/vm-probe-storage-${Date.now()}.json`;
      const tl = await targetLogin({
        url: opts.url,
        email: opts.email,
        password: opts.password,
        storageStatePath: tmp,
        headed: opts.headed,
      });
      if (tl.loggedIn) storageState = tmp;
      else notes.push(`login not completed: ${tl.message}`);
    } else if (!storageState) {
      // No creds — reuse the session the user established via target_login.
      const tmp = `${process.env.TMPDIR ?? "/tmp"}/vm-probe-storage-${Date.now()}.json`;
      try {
        if (await exportTargetState(tmp, opts.url)) storageState = tmp;
      } catch (err) {
        notes.push(`saved target session unavailable: ${(err as Error).message}`);
      }
    }

    const context = await browser.newContext({
      httpCredentials: basicAuthCredentials(),
      ...(storageState ? { storageState } : {}),
    });
    const page = await context.newPage();
    await page.goto(opts.url, { waitUntil: "domcontentloaded" }).catch((e) =>
      notes.push(`goto ${opts.url}: ${(e as Error).message}`)
    );

    // Perform the authored actions-so-far to unlock the gated state.
    for (const a of opts.actions ?? []) {
      try {
        if (a.op === "goto" && a.url) {
          await page.goto(a.url, { waitUntil: "domcontentloaded" });
        } else if (a.op === "wait") {
          await page.waitForTimeout(Math.min(10_000, a.ms ?? 1000));
        } else if (a.op === "press" && a.key) {
          await page.keyboard.press(a.key);
        } else if (a.target) {
          const loc = page.locator(a.target).first();
          if (a.op === "click") await loc.click({ timeout: 10_000 });
          else if (a.op === "hover") await loc.hover({ timeout: 10_000 });
          else if (a.op === "scrollTo") await loc.scrollIntoViewIfNeeded({ timeout: 10_000 });
          else if (a.op === "type") await loc.fill(a.text ?? "", { timeout: 10_000 });
        }
        await page.waitForTimeout(400); // let the UI settle / reveal new elements
      } catch (err) {
        notes.push(`action ${a.op} ${a.target ?? a.url ?? ""} failed: ${(err as Error).message}`);
        break; // stop at the first action that can't complete
      }
    }

    // Settle before scanning: revealing a gated panel (e.g. a "My avatars" tab)
    // often kicks off an async fetch, so the grid is EMPTY for a second or two
    // after the click. Scanning immediately returns a half-loaded DOM and the
    // agent wrongly concludes the item is missing. Wait for network to go idle,
    // plus a short grace, so lazy-loaded content is present when we scan.
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await page.waitForTimeout(1200);

    // Scan the (now possibly unlocked) DOM for interactive elements + headings.
    // The evaluate callback runs in the browser; `d`/`w` are document/window as
    // `any` so the Node-only tsconfig doesn't need DOM lib types.
    const limit = Math.max(1, Math.min(200, opts.maxElements ?? 80));
    const scanFn = (max: number) => {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const d: any = (globalThis as any).document;
      const w: any = globalThis as any;
      const sel =
        'a[href], button, input:not([type=hidden]), select, textarea, summary, ' +
        '[role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], ' +
        '[role=radio], [role=switch], [role=option], [role=textbox], [role=combobox], ' +
        '[contenteditable=true], [tabindex]:not([tabindex="-1"]), [onclick]';
      const headings = Array.from(d.querySelectorAll("h1,h2,h3"))
        .map((h: any) => (h.innerText || "").trim())
        .filter(Boolean)
        .slice(0, 30);
      const cssEscape = (s: string): string => (w.CSS?.escape ? w.CSS.escape(s) : s);
      const uniq = (css: string): boolean => {
        try {
          return d.querySelectorAll(css).length === 1;
        } catch {
          return false;
        }
      };
      const out: { role: string; name: string; selector: string }[] = [];
      const els = Array.from(d.querySelectorAll(sel)) as any[];
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue; // visible only
        const role = el.getAttribute("role") || el.tagName.toLowerCase();
        const name = (
          el.getAttribute("aria-label") ||
          el.innerText ||
          el.getAttribute("placeholder") ||
          el.getAttribute("alt") ||
          el.getAttribute("title") ||
          el.value ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60);
        // Ranked unique selector: data-testid → id → aria-label → role+text.
        let selector = "";
        const testid = el.getAttribute("data-testid");
        const aria = el.getAttribute("aria-label");
        if (testid && uniq(`[data-testid="${testid}"]`)) selector = `[data-testid="${testid}"]`;
        else if (el.id && uniq(`#${cssEscape(el.id)}`)) selector = `#${cssEscape(el.id)}`;
        else if (aria && uniq(`[aria-label="${aria}"]`)) selector = `[aria-label="${aria}"]`;
        else if (name && name.length <= 40) selector = `${el.tagName.toLowerCase()}:has-text("${name}")`;
        if (!selector) continue; // no stable selector → skip (agent shouldn't guess)
        out.push({ role, name, selector });
        if (out.length >= max) break;
      }
      return { headings, elements: out };
      /* eslint-enable @typescript-eslint/no-explicit-any */
    };
    const scan = (await page.evaluate(scanFn, limit)) as {
      headings: string[];
      elements: ProbeElement[];
    };

    await browser.close();
    return { url: page.url(), headings: scan.headings, elements: scan.elements, notes };
  } catch (err) {
    await browser.close().catch(() => undefined);
    return { url: opts.url, headings: [], elements: [], notes: [`probe failed: ${(err as Error).message}`] };
  }
}

/** Close the shared context (shutdown). Safe when nothing is open. */
export async function closeContext(): Promise<void> {
  if (!contextPromise) return;
  try {
    const ctx = await contextPromise;
    await ctx.close();
  } catch (err) {
    log(`error closing context: ${(err as Error).message}`);
  } finally {
    contextPromise = null;
  }
}

/** Close the target-site context (shutdown). Safe when nothing is open. */
export async function closeTargetContext(): Promise<void> {
  if (!targetContextPromise) return;
  try {
    const ctx = await targetContextPromise;
    await ctx.close();
  } catch (err) {
    log(`error closing target context: ${(err as Error).message}`);
  } finally {
    targetContextPromise = null;
  }
}
