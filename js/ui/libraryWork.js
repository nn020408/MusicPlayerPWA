// Running the library scan and the artist reading, and showing their status.
// What happens is announced through `libraryEvents`, so the search screen and
// the song rows can react without this module knowing about them.

import { createEmitter } from "../core/events.js";
import { escapeHtml } from "../core/text.js";
import { el } from "../core/dom.js";
import { forgetCovers } from "../data/covers.js";
import { clearFolderListCache, fetchLatestChangesLink } from "../data/graph.js";
import { syncLibraryChanges } from "../data/librarySync.js";
import { getLibraryRootId, isScanning, libraryTracks, loadCachedLibrary, scanLibrary, syncArtistsFile } from "../data/library.js";
import { shareArtists } from "../data/artistsShare.js";
import { syncIndexKeepAlive } from "../data/indexKeepAlive.js";
import { isIndexing, isLibraryWorkActive, startIndexing, stopLibraryWork } from "../data/indexer.js";
import { showToast } from "./toast.js";
import { LOADER_HTML } from "./loader.js";

export let libraryLoaded = false;

// What the library work (scan, artist reading) announces, so the features that
// care can react without the library code knowing about them:
//   "indexProgress" - artist reading advanced (or its state changed)
//   "loaded"        - the saved library was loaded when the app opened
//   "scanned"       - a folder scan finished       "scanFailed" - it didn't
//   "reset"         - the library was wiped to start again
//   "changed"       - OneDrive had changes (a Set of the folder ids they are in)
export const libraryEvents = createEmitter();

// ---------- Library scan (powers Search — the main view itself is folder browsing) ----------
// Tracks an in-progress scan so every caller (the automatic one on app open,
// and Search opening before it's finished) shares the same attempt instead
// of each kicking off its own — that was the cause of a second "Scanning…"
// toast firing if you opened Search while the automatic scan was still running.
let libraryLoadPromise = null;
let setupFailed = false; // the first setup was cut short: try again when the app or the network is back

// The library was replaced or wiped (new folder, restore, reset, sign-out): the
// next ensureLibraryLoaded() must load it again. forgetLoad also drops a load
// that is still in flight.
export function markLibraryStale({ forgetLoad = false } = {}) {
  libraryLoaded = false;
  setupFailed = false;
  if (forgetLoad) libraryLoadPromise = null;
}

// The saved library was just swapped in (restore) and is ready to use.
export function markLibraryLoaded() {
  libraryLoaded = true;
}

export async function ensureLibraryLoaded() {
  if (libraryLoaded) return;
  if (libraryLoadPromise) {
    await libraryLoadPromise; // already running — just wait for it, don't start another
    return;
  }
  if (loadCachedLibrary()) {
    libraryLoaded = true;
    libraryEvents.emit("loaded");
    kickOffIndexing(); // picks up wherever a previous session left off
    setTimeout(checkForNewMusic, SYNC_AFTER_OPEN_MS);
    return;
  }
  libraryLoadPromise = rescanLibrary(null, { setup: true }).finally(() => {
    libraryLoadPromise = null;
  });
  await libraryLoadPromise;
}

// ---------- Artist indexing (js/indexer.js) ----------
// Fire-and-forget: never awaited by whatever triggers it. startIndexing()
// itself no-ops if it's already running or a scan is in progress, so every
// "library just became available" path (cache hit, fresh scan, restore) can
// call this without coordinating.
export let indexState = "idle"; // idle | running | done | stopped | datasaver

// Once all artists are read, the list is saved to OneDrive for the other phone.
// A little later, so it never competes with opening the app or the first song.
const SHARE_ARTISTS_AFTER_MS = 20000;
let artistsShareTimer = null;

export function kickOffIndexing(force) {
  updateRescanButtonUI();
  // First fill in whatever the PC-made artists file knows (one small download),
  // then let the background indexer read only what's still missing.
  syncArtistsFile()
    .then(() => startIndexing({ force, onProgress: onIndexProgress }))
    .then((state) => {
      if (state !== "done") return;
      clearTimeout(artistsShareTimer);
      artistsShareTimer = setTimeout(shareArtists, SHARE_ARTISTS_AFTER_MS);
    })
    .finally(updateRescanButtonUI);
}

// Indexing waits in the background (Android stalls the network there). Pick it
// back up on its own the moment the app is on screen again or the network
// returns, so nobody has to reopen Settings to restart it. Not after the user
// pressed Stop, and not while data saver is holding it back.
function resumeIndexingIfWanted() {
  if (document.hidden) return;
  if (setupFailed && navigator.onLine !== false) ensureLibraryLoaded();
  if (!libraryLoaded) return;
  checkForNewMusic();
  if (isIndexPaused()) return;
  kickOffIndexing();
}

document.addEventListener("visibilitychange", resumeIndexingIfWanted);

window.addEventListener("online", resumeIndexingIfWanted);

// ---------- New music, by itself (data/librarySync.js) ----------
// Asked a few seconds after opening the app (never competing with the first
// screen or the first song), and when coming back to it or getting signal again.
const SYNC_AFTER_OPEN_MS = 5000;
const SYNC_EVERY_MS = 5 * 60 * 1000;
const SYNC_STUCK_MS = 3 * 60 * 1000; // a check Android froze in the background: give up on it and start another
let syncRun = 0;
let syncRunningSince = 0;
let syncDoneAt = 0;

async function checkForNewMusic() {
  const now = Date.now();
  if (!libraryLoaded || isScanning || document.hidden || navigator.onLine === false) return;
  if (now - syncDoneAt < SYNC_EVERY_MS || now - syncRunningSince < SYNC_STUCK_MS) return;
  const run = ++syncRun;
  syncRunningSince = now;
  try {
    const result = await syncLibraryChanges(() => libraryLoaded && run === syncRun);
    if (run !== syncRun || result.status === "skipped") return;
    syncDoneAt = Date.now();
    forgetCovers(result.touched);
    if (result.status === "needsScan") await rescanLibrary(null, { quiet: true });
    if (result.status !== "changed") return;
    if (result.added) {
      showToast(`${result.added.toLocaleString()} new song${result.added === 1 ? "" : "s"} added to your library`);
      if (!isIndexPaused()) kickOffIndexing();
    }
    libraryEvents.emit("changed", result.folderIds);
  } catch (err) {
    console.warn("Couldn't check OneDrive for new music, trying again later", err);
  } finally {
    if (run === syncRun) syncRunningSince = 0;
  }
}

// Artist reading is waiting for the user: they pressed Stop, or data saver is on.
export function isIndexPaused() {
  return indexState === "stopped" || indexState === "datasaver";
}

function onIndexProgress({ done, total, state, retryInSeconds }) {
  indexState = state;
  const pct = total ? Math.round((done / total) * 100) : 0;
  syncIndexKeepAlive(state, done, total, pct);
  el.resumeArtistsBtn.classList.toggle("hidden", !isIndexPaused() || done >= total);
  if (state === "running") {
    el.scanStatus.textContent = `Reading artist names in the background… ${done} of ${total} songs (${pct}%)`;
  } else if (state === "throttled") {
    el.scanStatus.textContent = `OneDrive pushed back, so we're easing off the pace for a moment… (${done} of ${total} songs, ${pct}%)`;
  } else if (state === "done") {
    el.scanStatus.textContent =
      done >= total
        ? `Artists ready — all ${total} songs indexed.`
        : `Artists read for ${done} of ${total} songs. The rest will be retried next time you open the app.`;
  } else if (state === "stopped") {
    el.scanStatus.textContent = `Artist indexing stopped at ${pct}%. It resumes next time you open the app, or tap Resume reading artists.`;
  } else if (state === "datasaver") {
    el.scanStatus.textContent = "Artist indexing is paused because data saver is on. Tap Resume reading artists to run it anyway.";
  }
  libraryEvents.emit("indexProgress");
}

// Cancels an in-progress scan and waits for it to actually wind down
// (stopLibraryWork() only signals — the loop still needs a moment to notice
// and drain) before resolving. Used wherever new library work is about to
// replace old (restore, a fresh manual rescan) so the old scan can't keep
// grinding on data that's about to be thrown away — capped so a stuck loop
// can't hang the caller forever.
export async function stopLibraryWorkAndWait() {
  stopLibraryWork();
  for (let i = 0; i < 40 && isLibraryWorkActive(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Settings' "Rescan library" button doubles as a Stop control while a scan or
// artist indexing is actively running — same button, same slot, since the
// states are mutually exclusive from the user's point of view.
export function updateRescanButtonUI() {
  const active = isLibraryWorkActive();
  el.rescanTitle.textContent = isScanning ? "Stop scanning" : isIndexing ? "Stop reading artists" : "Rescan library";
  el.rescanHint.textContent = active ? "You can carry on later." : "New songs show up by themselves. Use this only if something is missing.";
  el.rescanLibraryBtn.classList.toggle("danger", active);
}

// Mirrors scan progress into whichever of Settings / Search is currently
// open (or both), so they never show different or stale info.
function setScanProgressUI(html) {
  el.scanStatus.innerHTML = html;
  if (!el.searchOverlay.classList.contains("hidden") && !el.searchInput.value.trim()) {
    el.searchResults.innerHTML = `<p class="status-msg">${html}</p>`;
  }
}

const SETUP_TEXT = "Setting up your library. You can start listening now.";

// OneDrive's bookmark for this moment, so the next check for new music starts
// from here. Not worth waiting for on a bad connection: without it, that check
// simply compares the full list once.
function currentSyncLink() {
  const rootId = getLibraryRootId();
  const asked = fetchLatestChangesLink(rootId).then((url) => (url ? { rootId, url } : null)).catch(() => null);
  return Promise.race([asked, new Promise((r) => setTimeout(() => r(null), 5000))]);
}

// setup: the first scan of a new library, shown as one calm message and a thin
// line instead of counts. quiet: nobody asked for it, so no messages at all.
// scope (optional): { folderId, path } to refresh only that folder and everything
// beneath it; omit it to rescan the whole library (Settings' "Rescan library").
export async function rescanLibrary(scope = null, { setup = false, quiet = false } = {}) {
  // A scan already in progress (e.g. triggered elsewhere) would otherwise
  // keep running alongside this new one, both racing to write libraryTracks.
  await stopLibraryWorkAndWait();
  clearFolderListCache(); // otherwise "rescan" would just re-read cached folder data
  const say = (text, duration) => quiet || showToast(text, duration);
  if (setup) setupFailed = false;
  if (setup) el.setupLine.classList.remove("hidden");
  say(setup ? SETUP_TEXT : "Scanning your music for search…", setup ? 6000 : undefined);
  updateRescanButtonUI();
  // The counts of the part being scanned (the whole library, or just the scope) —
  // the last progress report of the scan holds its final totals.
  let finalFolderCount = 0;
  let finalSongCount = 0;
  const onProgress = (folders, tracks, warning) => {
    finalFolderCount = folders;
    finalSongCount = tracks;
    if (setup) return setScanProgressUI(`${LOADER_HTML}${escapeHtml(SETUP_TEXT)}`);
    const msg = `Scanning for search… ${folders} folder${folders === 1 ? "" : "s"}, ${tracks} song${tracks === 1 ? "" : "s"} found`;
    setScanProgressUI(`${LOADER_HTML}${escapeHtml(warning ? `${msg} (${warning})` : msg)}`);
  };
  try {
    await scanLibrary(onProgress, scope, currentSyncLink);
    if (!scope) syncDoneAt = Date.now();
    libraryLoaded = true;
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const libraryNote = `library: ${plural(libraryTracks.length, "song")}`;
    const summary = scope
      ? `Refreshed ${scope.path.split("/").pop()} — ${plural(finalFolderCount, "folder")}, ${plural(finalSongCount, "song")} (${libraryNote})`
      : `Search ready — ${plural(finalFolderCount, "folder")}, ${plural(libraryTracks.length, "song")} found`;
    el.scanStatus.textContent = summary;
    libraryEvents.emit("scanned");
    say(setup && libraryTracks.length ? `Your library is ready: ${libraryTracks.length.toLocaleString()} songs` : summary);
    kickOffIndexing();
  } catch (err) {
    console.error(err);
    el.scanStatus.textContent = "Scan failed: " + (err.message || err);
    libraryEvents.emit("scanFailed");
    if (setup) setupFailed = true;
    say(setup ? "Setup was interrupted. It carries on by itself when you're back online." : "Couldn't finish scanning your library");
  } finally {
    if (setup) el.setupLine.classList.add("hidden");
    updateRescanButtonUI();
  }
}