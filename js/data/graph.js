// Talks to the Microsoft Graph API to browse OneDrive and get streamable
// download URLs. Graph's @microsoft.graph.downloadUrl is a pre-authenticated,
// short-lived (~1hr) direct link — no auth header needed to actually stream it.



import { getAccessToken } from "./auth.js";

const GRAPH_ROOT = "https://graph.microsoft.com/v1.0";

// Retries `attempt()` with exponential backoff instead of failing outright —
// used for both folder listing and audio playback recovery, since a bad/spotty
// signal (rather than a real "offline" state navigator.onLine would catch)
// tends to make individual requests fail transiently rather than reliably.
// Deliberately does NOT wait for the browser's "online" event as the retry
// trigger — a phone reporting a connected-but-flaky signal never fires
// "offline" in the first place, so plain timed backoff is what actually
// recovers here.
export async function retryWithBackoff(attempt, { maxAttempts = 6, baseDelayMs = 2000, maxDelayMs = 20000, onRetry, shouldRetry = () => true } = {}) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (i === maxAttempts - 1 || !shouldRetry(err)) throw err;
      const delay = Math.min(baseDelayMs * 2 ** i, maxDelayMs);
      onRetry && onRetry(i + 1, delay, err);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// Accepts either a relative Graph path ("/me/drive/...") or a full absolute
// URL (used for @odata.nextLink pagination, which Graph returns as a full URL).
async function graphGet(pathOrUrl, { priority } = {}, isRetry) {
  const token = await getAccessToken(isRetry);
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : GRAPH_ROOT + pathOrUrl;
  const fetchOptions = { headers: { Authorization: `Bearer ${token}` } };
  // Fetch Priority Hints (Chrome/WebView 101+, ignored elsewhere) — lets the
  // background library scan's requests (see listFolder) yield the shared
  // per-origin connection pool to an interactive request (e.g. tapping play
  // mid-scan) instead of making it queue behind up to 5 scan requests.
  if (priority) fetchOptions.priority = priority;
  const res = await fetch(url, fetchOptions);
  // A 401 means the server itself just rejected this exact token -- retried
  // once with a forced fresh one instead of letting retryWithBackoff's
  // default shouldRetry just call getAccessToken() again, which would return
  // the SAME cached token (still "fresh" by its own clock) and burn through
  // the whole backoff for a request doomed to fail identically every time.
  if (res.status === 401 && !isRetry) return graphGet(pathOrUrl, { priority }, true);
  if (!res.ok) {
    const err = new Error(`Graph request failed: ${res.status}`);
    err.status = res.status; // lets callers tell "gone" (404) apart from a flaky connection
    throw err;
  }
  return res.json();
}

// Permanently deletes a song from OneDrive itself (sends it to the OneDrive
// recycle bin, same as deleting it there) — needs the Files.ReadWrite scope
// in core/config.js, not just Files.Read. A 404 here means it's already
// gone, which is the outcome the caller wanted anyway, so that's treated as
// success rather than an error.
export async function deleteItem(itemId) {
  const token = await getAccessToken();
  const res = await fetch(`${GRAPH_ROOT}/me/drive/items/${itemId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    const err = new Error(`Couldn't delete: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
}

// Revisiting a folder (breadcrumb back, reopening the app on the same
// folder, the library scan re-touching a folder already browsed) used to
// re-fetch it from Graph every single time. Cached per session — cleared
// only on an explicit rescan, since content changes are user-initiated here.
// Stores the in-flight PROMISE so concurrent callers share one request.
const folderListCache = new Map();

// Every song's artist, in the library's root folder. Written by the phone
// (data/artistsShare.js) and, if it's set up, by tools/scan-artists.js on the PC.
const ARTISTS_FILE_NAME = "nubeplayer-artists.json";

export function clearFolderListCache() {
  folderListCache.clear();
}

// Forgets only these folders' listings (something in them changed).
export function forgetFolderListings(folderIds) {
  for (const id of folderIds) folderListCache.delete(id);
}

// ---------- "What changed since last time?" ----------

const driveItemPath = (id) => (id === "root" ? "/me/drive/root" : `/me/drive/items/${id}`);

// A bookmark for "now", without listing anything: later, fetchChanges(id, link)
// reports only what happened after it.
export async function fetchLatestChangesLink(folderId) {
  const data = await graphGet(`${driveItemPath(folderId)}/delta?token=latest`, { priority: "low" });
  return data["@odata.deltaLink"] || null;
}

// Everything that changed under a folder since `link` (or, with no link, all
// that's in it). Resolves to { items, link } only when every page has arrived;
// an incomplete or odd answer throws, so it can never look like "all deleted".
export async function fetchChanges(folderId, link) {
  const items = [];
  let next = link || `${driveItemPath(folderId)}/delta`;
  for (;;) {
    const url = next;
    const page = await retryWithBackoff(() => graphGet(url, { priority: "low" }), {
      maxAttempts: 4,
      shouldRetry: (err) => !err.status || err.status === 429 || err.status >= 500,
    });
    if (!Array.isArray(page.value)) throw new Error("OneDrive sent an unexpected list of changes");
    // Only the few fields needed: the full items of a big library are many MB.
    for (const i of page.value) {
      items.push({
        id: i.id,
        name: i.name,
        parent: i.parentReference && i.parentReference.id,
        deleted: !!i.deleted,
        isFolder: !!i.folder,
        isAudio: !!(i.file && i.file.mimeType && i.file.mimeType.startsWith("audio/")),
        audio: i.audio,
      });
    }
    if (page["@odata.deltaLink"]) return { items, link: page["@odata.deltaLink"] };
    next = page["@odata.nextLink"];
    if (!next) throw new Error("OneDrive's list of changes ended early");
  }
}

// The artists file as it is right now, or null if there is none.
export async function fetchArtistsFile(folderId) {
  let item;
  try {
    item = await graphGet(`${driveItemPath(folderId)}:/${ARTISTS_FILE_NAME}`, { priority: "low" });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  const res = await fetch(item["@microsoft.graph.downloadUrl"], { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

export async function saveArtistsFile(folderId, data) {
  const token = await getAccessToken();
  const res = await fetch(`${GRAPH_ROOT}${driveItemPath(folderId)}:/${ARTISTS_FILE_NAME}:/content`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
}

// Whose OneDrive this is, for Settings > Account.
export async function fetchAccountName() {
  const me = await graphGet("/me");
  return [me.displayName, me.mail || me.userPrincipalName].filter(Boolean).join(" · ");
}

// The id OneDrive itself uses for an item ("root" is only a nickname).
export async function fetchItemId(itemId) {
  const data = await graphGet(driveItemPath(itemId), { priority: "low" });
  return data.id || itemId;
}

// List the contents of a OneDrive folder ("root" for the top level).
// Note: deliberately no $select here — on personal OneDrive accounts,
// $select unreliably drops the @microsoft.graph.downloadUrl annotation, and
// we fetch that fresh right before playback anyway (see getDownloadUrl).
//
// Graph paginates children (~200 per page) via @odata.nextLink — folders
// with more files than that would silently lose items if we only read the
// first page, so we follow every page until exhausted.
export function listFolder(folderId, { priority } = {}) {
  if (folderListCache.has(folderId)) return folderListCache.get(folderId);

  const promise = (async () => {
    let nextUrl =
      folderId === "root" ? "/me/drive/root/children" : `/me/drive/items/${folderId}/children`;
    let items = [];
    while (nextUrl) {
      const data = await graphGet(nextUrl, { priority });
      items = items.concat(data.value || []);
      nextUrl = data["@odata.nextLink"] || null;
    }

    const folders = items
      .filter((i) => i.folder)
      .sort((a, b) => a.name.localeCompare(b.name));
    const tracks = items
      .filter((i) => i.file && i.file.mimeType && i.file.mimeType.startsWith("audio/"))
      .sort((a, b) => a.name.localeCompare(b.name));

    // The artists file, if this folder has one: lets library.js fetch it
    // without a second listing.
    const artistsFile = items.find((i) => i.file && i.name === ARTISTS_FILE_NAME) || null;

    return { folders, tracks, artistsFile };
  })();

  folderListCache.set(folderId, promise);
  promise.catch(() => folderListCache.delete(folderId)); // don't cache failures
  return promise;
}

// Fetch a fresh download URL for an item. No $select is used — a plain GET
// on a personal OneDrive driveItem includes @microsoft.graph.downloadUrl by
// default, which is more reliable than trying to select it explicitly.
// `silent` skips the console.error below — used by library.js's background
// artist-enrichment pass, where a missing downloadUrl for one of thousands of
// tracks is routine and already handled (that track just stays unresolved),
// not a real problem worth surfacing in the user-visible error log the way a
// genuine playback failure is.
export async function refreshDownloadUrl(itemId, { silent, priority } = {}) {
  const data = await graphGet(`/me/drive/items/${itemId}`, { priority });
  const url = data["@microsoft.graph.downloadUrl"];
  if (!url) {
    if (!silent) console.error("Graph item response missing downloadUrl", data);
    throw new Error("OneDrive didn't provide a download link for this item");
  }
  return url;
}

// Always fetch fresh — download URLs are short-lived and per-request anyway.
export async function getDownloadUrl(item, options) {
  return refreshDownloadUrl(item.id, options);
}

// OneDrive auto-generates thumbnails from embedded cover art for most audio
// files. Cached in-memory only for this session (thumbnail URLs are also
// short-lived, so no point persisting them).
//
// The cache stores the in-flight PROMISE, not just the resolved value — so if
// playCurrent() and the track-change UI both ask for the same track's art at
// nearly the same time, they share one network request instead of firing two.
//
// OneDrive's thumbnail links stop working after some hours, and the app can
// stay open far longer than that -- so a cached link is only reused for
// THUMBNAIL_LINK_MAX_AGE_MS, then asked for again. (Before, a long session
// ended up showing no covers at all once every cached link had expired.)
const THUMBNAIL_LINK_MAX_AGE_MS = 45 * 60 * 1000;
const thumbnailCache = new Map(); // itemId -> { promise, at }

// A cover link that didn't load (expired early, or broken): the next ask
// gets a fresh one.
export function forgetThumbnailUrl(itemId) {
  thumbnailCache.delete(itemId);
}

export function getThumbnailUrl(itemId) {
  const cached = thumbnailCache.get(itemId);
  if (cached && Date.now() - cached.at < THUMBNAIL_LINK_MAX_AGE_MS) return cached.promise;
  const promise = (async () => {
    try {
      const data = await graphGet(`/me/drive/items/${itemId}/thumbnails`);
      const set = data.value && data.value[0];
      // "large" (up to 800px): the full player's cover fills most of the
      // screen width, and "medium" (176px) stretched that far looked soft.
      // One picture serves both players; the next songs' covers are
      // downloaded ahead of time (playerUI.js), so the bigger file doesn't
      // make covers appear any later.
      const pick = set && (set.large || set.medium || set.small);
      return (pick && pick.url) || null;
    } catch (err) {
      // A failed lookup (no signal) isn't remembered as "no cover": it's
      // asked again next time. A song that genuinely has none stays cached above.
      thumbnailCache.delete(itemId);
      return null;
    }
  })();
  thumbnailCache.set(itemId, { promise, at: Date.now() });
  return promise;
}
