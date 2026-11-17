// data/auth.js's native token refresh: concurrent callers near expiry must
// share one refresh request, not fire one each. Refresh tokens are typically
// single-use/rotating, so two requests racing with the same (about to be
// invalidated) refresh token can have the second one rejected even though
// the first actually succeeded — forcing a spurious full sign-out in an app
// that routinely has several Graph requests in flight at once (the indexer,
// prefetching, a folder listing).
//
// The actual refresh-token POST lives in native (NativeAuthClient.java) —
// auth.js only ever calls NativePlayer.getAccessToken() and relays the
// result, confirmed on-device as the fix for an account lockout: JS used to
// run its own separate POST here too, and that second, uncoordinated copy
// racing native's own refresh is what got the login flagged by Microsoft as
// a "client request loop" (AADSTS50196). This test's own single-flight
// guard (refreshPromise) still matters even with native doing the real
// work — without it, 3 concurrent callers would still make 3 redundant
// plugin calls instead of sharing 1.
const path = require("path");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..");
process.chdir(ROOT);
let bad = 0;
const check = (name, ok, detail = "") => {
  if (!ok) bad++;
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  [" + detail + "]" : ""));
};

// Minimal native-platform + storage stub — auth.js touches no DOM at all, so
// this doesn't need jsdom, same as tests/playback-intent.test.js.
const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};

let postCalls = 0;
let postDelayMs = 20; // a window a second concurrent call could race into
let nativeShouldFail = false;
let nativeFailCode = "TEMPORARY"; // what NativePlayerPlugin.getAccessToken() rejects with -- see its own comment
globalThis.window = {
  location: { origin: "https://localhost", pathname: "/index.html" }, // auth.js's web-side MSAL config reads this unconditionally at module load
  Capacitor: {
    isNativePlatform: () => true,
    Plugins: {
      NativePlayer: {
        // Stands in for NativeAuthClient's own refresh — the single place
        // the real POST happens now (see this file's header comment).
        getAccessToken: () => new Promise((resolve, reject) => {
          setTimeout(() => {
            postCalls++;
            if (nativeShouldFail) { reject(Object.assign(new Error("Token refresh failed"), { code: nativeFailCode })); return; }
            resolve({ accessToken: "fresh-token-" + postCalls, refreshToken: "fresh-refresh-" + postCalls, expiresAt: Date.now() + 3600 * 1000 });
          }, postDelayMs);
        }),
        addListener: () => {}, // auth.js registers the "nativeAuthTokensUpdated" listener unconditionally at module load on the native side
        setAuthTokens: () => {}, // storeNativeTokens() echoes the fresh token back to native after every refresh
      },
      App: { addListener: () => {} }, // auth.js registers its OAuth-redirect listener unconditionally at module load on the native side
      Browser: { open: () => {}, close: () => Promise.resolve() },
    },
  },
};
globalThis.msal = { PublicClientApplication: function () { return {}; } }; // auth.js constructs this unconditionally at module load, web side

(async () => {
  const { getAccessToken } = await import(pathToFileURL(path.join(ROOT, "js", "data", "auth.js")).href);

  // ---- no tokens stored at all: a clear "not signed in" error, no network call
  let threwNotSignedIn = false;
  try { await getAccessToken(); } catch (e) { threwNotSignedIn = /Not signed in/.test(e.message); }
  check("no stored tokens: throws a clear error, no request made", threwNotSignedIn && postCalls === 0);

  // ---- an already-expired token: concurrent callers share ONE refresh request
  store.nativeAuthTokens = JSON.stringify({ accessToken: "stale", refreshToken: "refresh-1", expiresAt: Date.now() - 1000 });
  const [a, b, c] = await Promise.all([getAccessToken(), getAccessToken(), getAccessToken()]);
  check("only one refresh request was actually sent for 3 concurrent callers", postCalls === 1, `${postCalls} requests`);
  check("every concurrent caller got the same fresh token", a === b && b === c, `${a} / ${b} / ${c}`);

  // ---- a still-valid token: returned directly, no network call at all
  postCalls = 0;
  store.nativeAuthTokens = JSON.stringify({ accessToken: "still-good", refreshToken: "refresh-2", expiresAt: Date.now() + 10 * 60 * 1000 });
  const direct = await getAccessToken();
  check("a non-expired token is returned without refreshing", direct === "still-good" && postCalls === 0);

  // ---- a network/temporary failure must NOT sign the user out
  store.nativeAuthTokens = JSON.stringify({ accessToken: "stale2", refreshToken: "good-refresh", expiresAt: Date.now() - 1000 });
  nativeShouldFail = true;
  nativeFailCode = "TEMPORARY";
  let threwConnection = false;
  try { await getAccessToken(); } catch (e) { threwConnection = /check your connection/.test(e.message); }
  check("a temporary refresh failure keeps the stored tokens", threwConnection && store.nativeAuthTokens !== undefined);

  // ---- a failure with no code at all is treated the same safe way
  nativeFailCode = undefined;
  try { await getAccessToken(); } catch (e) { /* expected */ }
  check("an unclassified refresh failure keeps the stored tokens", store.nativeAuthTokens !== undefined);

  // ---- once the connection is back, the same stored tokens just work again
  nativeShouldFail = false;
  const recovered = await getAccessToken();
  check("the next refresh succeeds without signing in again", /^fresh-token-/.test(recovered));

  // ---- only a real rejection by Microsoft ends the session
  store.nativeAuthTokens = JSON.stringify({ accessToken: "stale3", refreshToken: "bad-refresh", expiresAt: Date.now() - 1000 });
  nativeShouldFail = true;
  nativeFailCode = "TOKEN_DEAD";
  let threwExpired = false;
  try { await getAccessToken(); } catch (e) { threwExpired = /Sign-in expired/.test(e.message); }
  check("a rejected sign-in clears the stored tokens and says sign-in expired", threwExpired && store.nativeAuthTokens === undefined);

  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FAIL auth-refresh test crashed: " + (e && e.stack || e)); process.exit(1); });
