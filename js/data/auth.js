// Handles sign-in with a personal Microsoft account.
//
// Two completely separate implementations, chosen by isNative():
// - Web (the real website): MSAL.js redirect flow, unchanged from before.
// - Native (the Capacitor Android app): @capacitor-community/generic-oauth2,
//   which opens the system browser (Custom Tabs) and returns via a custom
//   msauth:// URL scheme. MSAL's loginRedirect flow can't be used here — it
//   depends on the OAuth redirect landing back on Capacitor's embedded
//   WebView at its virtual https://localhost origin, and that specific kind
//   of external-redirect-driven navigation is a documented, unresolved
//   Capacitor/Android limitation (net::ERR_CONNECTION_REFUSED even though
//   the login itself succeeds — confirmed via device logs). See
//   nativeMediaSession() in player.js for the same isNative() pattern.
//
// Both sides expose the same five functions (initAuth, signIn, signOut,
// getAccessToken, getActiveAccount) so the UI and js/data/graph.js need no
// platform-specific code at all.

import { APP_CONFIG } from "../core/config.js";
import { isNative } from "../core/platform.js";

// ---------- Web: MSAL.js redirect flow ----------

const msalInstance = new msal.PublicClientApplication({
  auth: {
    clientId: APP_CONFIG.clientId,
    authority: APP_CONFIG.authority,
    // The directory containing index.html (works whether the app is hosted
    // at the domain root or under a subpath, e.g. GitHub Pages project sites
    // at "https://user.github.io/repo/"). manifest.json's start_url/scope are
    // both "./" (relative), so the home-screen shortcut resolves to this same
    // directory too — keeping this in sync with however the app was opened.
    redirectUri: window.location.origin + window.location.pathname.replace(/[^/]*$/, ""),
  },
  cache: {
    cacheLocation: "localStorage",
    storeAuthStateInCookie: false,
  },
});

async function webInitAuth() {
  await msalInstance.initialize();
  const response = await msalInstance.handleRedirectPromise();
  if (response && response.account) {
    msalInstance.setActiveAccount(response.account);
  }
  return webGetActiveAccount();
}

function webGetActiveAccount() {
  const active = msalInstance.getActiveAccount();
  if (active) return active;
  const accounts = msalInstance.getAllAccounts();
  if (accounts.length > 0) {
    msalInstance.setActiveAccount(accounts[0]);
    return accounts[0];
  }
  return null;
}

async function webSignIn() {
  await msalInstance.loginRedirect({ scopes: APP_CONFIG.scopes });
}

function webSignOut() {
  msalInstance.logoutRedirect();
}

async function webGetAccessToken() {
  const account = webGetActiveAccount();
  if (!account) throw new Error("Not signed in");
  try {
    const result = await msalInstance.acquireTokenSilent({
      scopes: APP_CONFIG.scopes,
      account,
    });
    return result.accessToken;
  } catch (err) {
    // Silent refresh failed (expired session, etc.) — fall back to interactive.
    await msalInstance.acquireTokenRedirect({ scopes: APP_CONFIG.scopes });
    throw err; // page will redirect away before this matters
  }
}

// ---------- Native: hand-rolled Authorization Code + PKCE flow ----------
// Bypasses @capacitor-community/generic-oauth2 entirely. That plugin wraps
// AppAuth-Android, whose internal Activity/requestCode handling kept hitting
// Android-specific dispatch bugs (redirect format, a cancellation race, a
// response-parsing error, a duplicate-relay-activity bug, and finally the
// same "Capacitor can't match this requestCode to a plugin" failure even
// after fixing all of those) — never reliably completing a sign-in.
//
// This uses only Capacitor's own core plugins instead: Browser (opens the
// system browser for the login page) and App (a plain "appUrlOpen" event
// when the browser hands off to our custom URL scheme) — neither involves
// any ActivityResult/requestCode plumbing at all. The token exchange itself
// is a completely standard OAuth2 Authorization Code + PKCE POST, done via
// CapacitorHttp (routed through native Android networking) rather than
// fetch() — a plain WebView fetch() to Microsoft's token endpoint risks CORS
// rejection, since our origin (https://localhost) isn't a registered
// Single-page-application redirect origin the way the real website's is.

const NATIVE_TOKEN_KEY = "nativeAuthTokens"; // {accessToken, refreshToken, expiresAt} — parallels MSAL's own localStorage cache, no key collision
const NATIVE_PENDING_KEY = "nativeAuthPending"; // {codeVerifier, state}, held only between opening the browser and getting the redirect back
const NATIVE_REDIRECT_URL = "com.nikko.musicplayerpwa://auth"; // must match capacitor.config.json's appId + the manifest's custom-scheme intent-filter host

function base64UrlEncode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomPkceString() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(input) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return base64UrlEncode(new Uint8Array(digest));
}

function getStoredNativeTokens() {
  try {
    return JSON.parse(localStorage.getItem(NATIVE_TOKEN_KEY) || "null");
  } catch {
    return null;
  }
}

// Only for a token JS itself originated (sign-in) -- native doesn't have
// this one yet, so it needs pushing. For a token that came FROM native
// (its own refresh, or NativePlayer.getAccessToken()'s result), use
// cacheNativeTokensLocally() instead: echoing it straight back here used to
// corrupt native's own copy (confirmed on-device -- every echo-back
// overwrote NativeAuthClient's correct ~1hr expiresAt with one that read as
// already-expired, forcing it to refresh again on literally the next check,
// forever, which is what made Next/Previous feel permanently broken even
// after the dual-refresh race itself was fixed). Native is always the
// source of truth for its own tokens; it never needs reminding.
function storeNativeTokens(tokens) {
  cacheNativeTokensLocally(tokens);
  pushTokensToNative(tokens);
}

// localStorage only -- see storeNativeTokens's own comment for why this is
// the one to use for anything that already came from native.
function cacheNativeTokensLocally(tokens) {
  localStorage.setItem(NATIVE_TOKEN_KEY, JSON.stringify(tokens));
}

function pushTokensToNative(tokens) {
  const plugin = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (plugin) plugin.setAuthTokens(tokens);
}

// Routed through native networking (see file-header comment) rather than
// fetch(), so this only ever runs on the native side.
async function tokenEndpointRequest(params) {
  const result = await window.Capacitor.Plugins.CapacitorHttp.post({
    url: `${APP_CONFIG.authority}/oauth2/v2.0/token`,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    data: params,
  });
  if (result.status < 200 || result.status >= 300) {
    const msg = (result.data && (result.data.error_description || result.data.error)) || `Token request failed (${result.status})`;
    throw new Error(msg);
  }
  return result.data;
}

function tokensFromResponse(data) {
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
}

// Hands native this copy only when native has none of its own. Native's is
// the newer one whenever they differ (it may have refreshed while the WebView
// was frozen or gone), and overwriting it on every launch pushed a possibly
// older refresh token back over the current one.
//
// The other direction matters too: if this copy is missing but native still
// holds a sign-in (sign-out and a real rejection both clear native's as well,
// so that only happens when this copy alone was lost), the session is still
// valid -- a placeholder marks it signed in, and the first token request
// fetches the real values from native as usual.
async function nativeInitAuth() {
  const tokens = getStoredNativeTokens();
  const plugin = window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  let nativeHasTokens = false;
  try {
    nativeHasTokens = !!(plugin && plugin.hasAuthTokens && (await plugin.hasAuthTokens()).value);
  } catch {
    nativeHasTokens = false;
  }
  if (tokens && !nativeHasTokens) pushTokensToNative(tokens);
  if (!tokens && nativeHasTokens) cacheNativeTokensLocally({ accessToken: "", refreshToken: "", expiresAt: 0 });
  return nativeGetActiveAccount();
}

function nativeGetActiveAccount() {
  return getStoredNativeTokens() ? { native: true } : null;
}

let pendingSignIn = null; // {resolve, reject} for the in-flight nativeSignIn() promise, settled from the appUrlOpen listener below

async function nativeSignIn() {
  const codeVerifier = randomPkceString();
  const state = randomPkceString();
  const codeChallenge = await sha256Base64Url(codeVerifier);
  localStorage.setItem(NATIVE_PENDING_KEY, JSON.stringify({ codeVerifier, state }));

  const authUrl =
    `${APP_CONFIG.authority}/oauth2/v2.0/authorize?` +
    `client_id=${encodeURIComponent(APP_CONFIG.clientId)}` +
    `&response_type=code` +
    `&redirect_uri=${encodeURIComponent(NATIVE_REDIRECT_URL)}` +
    `&scope=${encodeURIComponent(APP_CONFIG.scopes.join(" "))}` +
    `&code_challenge=${encodeURIComponent(codeChallenge)}` +
    `&code_challenge_method=S256` +
    `&state=${encodeURIComponent(state)}`;

  return new Promise((resolve, reject) => {
    pendingSignIn = { resolve, reject };
    window.Capacitor.Plugins.Browser.open({ url: authUrl });
  });
}

// Registered once at load — handles the OAuth redirect whenever the system
// browser hands off to our custom scheme, regardless of when that happens.
if (isNative()) {
  window.Capacitor.Plugins.App.addListener("appUrlOpen", async (event) => {
    if (!event.url || !event.url.startsWith(NATIVE_REDIRECT_URL)) return;
    window.Capacitor.Plugins.Browser.close().catch(() => {});

    const callback = pendingSignIn;
    pendingSignIn = null;
    const pending = JSON.parse(localStorage.getItem(NATIVE_PENDING_KEY) || "null");
    localStorage.removeItem(NATIVE_PENDING_KEY);

    try {
      const url = new URL(event.url);
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error_description") || url.searchParams.get("error");
      if (error) throw new Error(error);
      if (!code || !pending || state !== pending.state) throw new Error("Sign-in response invalid or expired");

      const data = await tokenEndpointRequest({
        client_id: APP_CONFIG.clientId,
        grant_type: "authorization_code",
        code,
        redirect_uri: NATIVE_REDIRECT_URL,
        code_verifier: pending.codeVerifier,
        scope: APP_CONFIG.scopes.join(" "),
      });
      storeNativeTokens(tokensFromResponse(data));
      callback && callback.resolve();
    } catch (err) {
      callback && callback.reject(err);
    }
  });
}

// Bumped on sign-out, checked before a refresh that was already in flight at
// that moment writes its result back to localStorage -- without this, a
// refresh racing a sign-out could land right after nativeSignOut() cleared
// NATIVE_TOKEN_KEY and silently resurrect it, leaving the app looking signed
// in again with tokens native itself just discarded.
let authGeneration = 0;

function nativeSignOut() {
  authGeneration++;
  localStorage.removeItem(NATIVE_TOKEN_KEY);
  const plugin = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (plugin) plugin.clearAuthTokens();
}

// Native rotated the refresh token on its own (a Graph call for Next/
// Previous/auto-advance needed a refresh while the WebView was frozen) —
// keeps this copy in sync. See NativeAuthClient.java's notifyAuthTokensUpdated().
// Local cache only (see storeNativeTokens's comment) -- native already has
// this exact value, it's who sent it.
if (isNative()) {
  const plugin = window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (plugin) plugin.addListener("nativeAuthTokensUpdated", (tokens) => cacheNativeTokensLocally(tokens));
}

// Native gave up on the tokens (Microsoft rejected a refresh) -- without
// this, this copy kept trusting its own cached expiresAt (up to ~55 more
// minutes) even though native had already discarded the same tokens and
// would reject any further use of them. See NativeAuthClient's
// TokenRejectedException / notifyAuthTokensCleared().
if (isNative()) {
  const plugin = window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (plugin) plugin.addListener("nativeAuthTokensCleared", () => localStorage.removeItem(NATIVE_TOKEN_KEY));
}

// Shared by every concurrent caller so a burst of Graph requests near expiry
// (the indexer, several prefetches, a folder listing all asking for a token
// around the same moment) can't fire the refresh more than once — refresh
// tokens are typically single-use/rotating, so a second request racing the
// first with the same (about-to-be-invalidated) token can get rejected even
// though the first one actually succeeded, forcing a spurious full sign-out.
let refreshPromise = null;
// Whether refreshPromise's own in-flight call was itself forced -- a
// force:false caller may reuse a force:false (or stronger) refresh already in
// flight, but a force:true caller may NOT reuse a force:false one. Confirmed
// as a real bug without this split: that in-flight force:false call can still
// resolve to the same cached token native considers "fresh by its own clock"
// even though it just 401'd against Graph, which is exactly what the force:
// true caller needed a real refresh to get past -- silently losing force
// semantics and handing back the same already-401'd token.
let refreshPromiseForce = false;

// force bypasses the "still fresh by our own clock" shortcut -- for a caller
// who just got a 401 from Graph itself using this exact cached token, which
// this clock-based check alone can never catch (see graph.js's graphGet()).
async function nativeGetAccessToken(force) {
  const tokens = getStoredNativeTokens();
  if (!tokens) throw new Error("Not signed in");
  if (!force && tokens.expiresAt - 60000 > Date.now()) return tokens.accessToken;

  if (refreshPromise && (refreshPromiseForce || !force)) return refreshPromise;
  const myGeneration = authGeneration;
  refreshPromiseForce = force;
  const thisPromise = (async () => {
    try {
      // Routed through native's own NativeAuthClient instead of POSTing the
      // refresh grant here directly -- this used to run its own independent
      // refresh, racing native's (NativePlayerPlugin.resolveAndLoad() needs
      // one too, for Next/Previous/auto-advance). Two uncoordinated refreshes
      // of the same rotating token within the same second or two is exactly
      // what got this account's login rejected by Microsoft as a "client
      // request loop" (AADSTS50196) -- confirmed on-device, not theoretical.
      // Native's own single-flight guard (NativeAuthClient.getAccessToken()
      // is `synchronized`) now covers both call sites because there's only
      // one implementation left to call -- so a force:true call made here
      // right after a force:false one is still safely serialized there, even
      // though it isn't shared with that earlier call above.
      const plugin = window.Capacitor.Plugins.NativePlayer;
      let fresh;
      try {
        fresh = await plugin.getAccessToken({ force });
      } catch (err) {
        if (!err || err.code !== "NO_TOKENS") throw err;
        // Native lost its copy (not a rejection): give it ours and try once
        // more -- unless ours is only the placeholder from nativeInitAuth().
        if (!tokens.refreshToken) throw err;
        await plugin.setAuthTokens(tokens);
        fresh = await plugin.getAccessToken({ force });
      }
      // Don't resurrect tokens in localStorage if sign-out happened while
      // this was in flight -- see authGeneration's own comment.
      if (myGeneration === authGeneration) cacheNativeTokensLocally(fresh);
      return fresh.accessToken;
    } catch (err) {
      // The sign-in is only given up when Microsoft itself rejected it (or
      // there is truly no token left). Confirmed as a real bug when EVERY
      // failure landed here the same way: one refresh attempted on a bad
      // connection wiped the stored tokens, and the next app start showed the
      // sign-in screen for an account that was still perfectly valid.
      const code = err && err.code;
      if (code === "TOKEN_DEAD" || code === "NO_TOKENS") {
        localStorage.removeItem(NATIVE_TOKEN_KEY);
        throw new Error("Sign-in expired — please sign in again");
      }
      throw new Error("Couldn't refresh your sign-in — check your connection");
    } finally {
      // Only if nothing newer (e.g. a force:true call this one couldn't
      // share) has already replaced it -- otherwise this would wipe out that
      // newer in-flight call's own entry.
      if (refreshPromise === thisPromise) refreshPromise = null;
    }
  })();
  refreshPromise = thisPromise;
  return refreshPromise;
}

// ---------- Public API — picks a side, used by the UI and graph.js ----------

export function initAuth() {
  return isNative() ? nativeInitAuth() : webInitAuth();
}

export function getActiveAccount() {
  return isNative() ? nativeGetActiveAccount() : webGetActiveAccount();
}

export function signIn() {
  return isNative() ? nativeSignIn() : webSignIn();
}

export function signOut() {
  return isNative() ? nativeSignOut() : webSignOut();
}

// force: see nativeGetAccessToken's own comment. Not needed on web -- MSAL
// already reacts to a 401 as part of its own token-acquisition flow.
export function getAccessToken(force) {
  return isNative() ? nativeGetAccessToken(force) : webGetAccessToken();
}
