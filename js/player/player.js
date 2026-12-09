// Streaming audio playback + lock-screen / notification controls via the
// Media Session API, plus shuffle/repeat queue management.

import { isNative } from "../core/platform.js";
import { pauseWithGrace, setWantsToPlay, wantsToPlay } from "../core/playbackIntent.js";
import { getDownloadUrl, getThumbnailUrl, refreshDownloadUrl, retryWithBackoff } from "../data/graph.js";
import { readId3Tags } from "../data/id3.js";
import { forgetTrack, libraryArtistFor, libraryTracks, slimTrack } from "../data/library.js";
import { updateCarMetadata, updateCarPlaybackState } from "./carMediaSession.js";
import { NativeAudioElement } from "./nativeAudioElement.js";
import { armPendingAdvanceFeedback, cacheRealTags, clearPendingAdvanceFeedback, initNativeQueueSync, syncNativeQueue, syncNativeRepeatMode } from "./nativeQueueSync.js";
import { clearAllPrefetches, prefetchDownloadUrl, prefetchNextTrackBlob, takePrefetchedBlobUrl, takePrefetchedUrl } from "./prefetch.js";

// Present only inside the Capacitor Android app (native foreground service, never frozen like the WebView's <audio>); guarded so jsdom tests fall back to <audio>.
function nativePlayerPlugin() {
  return isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
}

export const audioEl = nativePlayerPlugin() ? new NativeAudioElement(nativePlayerPlugin()) : new Audio();
audioEl.preload = "auto";

// player (const, below) isn't initialized yet here -- passed as a thunk, read only once the listener fires.
initNativeQueueSync(applyNativeTrackChange, () => player.onStatus);

// Only present inside the Capacitor-wrapped Android app (js/vendor/) — a
// real Android foreground service tied to media playback, which is what
// actually survives Samsung's background process killing. navigator.
// mediaSession alone (used below, unconditionally) only gets the browser's
// best-effort background exemption, which Samsung ignores regardless of
// battery-optimization settings. Harmless no-op everywhere else (the plain
// website, or if the vendor scripts ever fail to load).
//
// Suppressed once the new native engine (nativePlayerPlugin() above) is
// active: confirmed on-device that running both sessions at once doesn't
// just waste calls, it actively breaks things — Android picked THIS one
// (whichever session gets touched most recently looks "more active" to it)
// as the session hardware/Bluetooth/lock-screen buttons route to, even
// though its own action handlers still need the WebView's JS to be running
// to do anything — exactly the problem the native engine exists to avoid.
// Leaving this plugin's own session merely unused/stale is what lets
// Android correctly prefer the new one instead.
function nativeMediaSession() {
  if (nativePlayerPlugin()) return false;
  return window.Capacitor && window.Capacitor.isNativePlatform() && window.Capacitor.Plugins.MediaSession;
}

export let queue = [];
let queueIndex = -1;

// The song that is current (playing or paused), or undefined when nothing is queued.
export function currentTrack() {
  return queue[queueIndex];
}
let playOrder = []; // sequence of indices into `queue` — the actual play order
let orderPos = -1; // position within playOrder
export let shuffleOn = false;
export let repeatMode = "off"; // "off" | "all" | "one"
let playStartedAt = 0; // ms timestamp, used to guess when a downloadUrl may have expired
let currentArtBlobUrl = null; // tracks the last embedded-art blob URL so we can revoke it
let currentBlobUrl = null; // tracks the audio object URL backing audioEl.src (if any), so we can revoke it once we move off it
let loadedTrackId = null; // id of the track audioEl.src actually corresponds to right now — see playPause()
// Bumped on every playCurrent() call, regardless of which track it's for.
// Comparing currentTrack() === item alone breaks under Next/Previous
// ping-pong during a network retry: going B -> A -> B while B's original
// retry is still in flight makes that stale attempt's item reference match
// again, so it can win a race against the fresh attempt and land the wrong
// track's audio/metadata. A monotonically increasing token makes every
// playCurrent() call unambiguous regardless of whether the track it's for
// happens to repeat.
let playGeneration = 0;

// Set true only when playback has genuinely given up after exhausting every
// retry on a network-shaped failure (not a real "offline" event, which mobile
// connections rarely fire cleanly — see the comment on retryWithBackoff's
// caller in graph.js). The "online" listener below is what actually closes
// the loop other apps (Spotify, YouTube) have and this one didn't: without
// it, once the bounded retries above give up, nothing ever tries again on its
// own, even once the connection genuinely comes back — it just stays silent
// until you manually hit play.
let playbackNeedsNetworkRecovery = false;
window.addEventListener("online", () => {
  if (!playbackNeedsNetworkRecovery) return;
  playbackNeedsNetworkRecovery = false;
  resumePlayback();
});

// ---------- Remembering what was playing across app restarts ----------
const PLAYBACK_STATE_KEY = "lastPlaybackState";
let pendingResumeIndex = -1; // queueIndex a restored position applies to
let pendingResumePosition = 0;
let hasPendingResume = false;
let lastStateSaveAt = 0;

// Uses the same slim shape as the library cache (id/name/audio only) — the
// queue can be a whole folder or search result, and saving the raw Graph
// items (with their long download URLs etc.) on every pause/tick would risk
// the same localStorage-quota problem we already hit with the library cache.
// overridePosition lets a caller record a position other than audioEl's
// current one — playCurrent() uses this to save the *new* track immediately
// on attempt, before audioEl.src has even been reassigned to it, so
// audioEl.currentTime (still the previous track's position at that point)
// never leaks into the new track's saved entry.
function savePlaybackState(overridePosition) {
  const item = currentTrack();
  if (!item) return;
  try {
    localStorage.setItem(
      PLAYBACK_STATE_KEY,
      JSON.stringify({
        queue: queue.map((t) => slimTrack(t)),
        queueIndex,
        position: overridePosition != null ? overridePosition : audioEl.currentTime || 0,
        shuffleOn,
        repeatMode,
      })
    );
  } catch (err) {
    console.warn("Couldn't save playback state", err);
  }
}

// Restores queue/position state only — does NOT fetch a download URL or
// start audio, so reopening the app doesn't use data until you actually tap
// play. Returns the track to display, or null if there's nothing saved.
export function restorePlaybackState() {
  try {
    const raw = localStorage.getItem(PLAYBACK_STATE_KEY);
    if (!raw) return null;
    const state = JSON.parse(raw);
    if (!Array.isArray(state.queue) || !state.queue.length) return null;
    if (state.queueIndex < 0 || state.queueIndex >= state.queue.length) return null;

    queue = state.queue;
    queueIndex = state.queueIndex;
    shuffleOn = !!state.shuffleOn;
    repeatMode = state.repeatMode || "off";
    buildOrder(queueIndex);
    syncNativeQueue(queue, playOrder, orderPos, repeatMode); // native's own queue is otherwise empty until the first mutator runs
    pendingResumeIndex = queueIndex;
    pendingResumePosition = state.position || 0;
    hasPendingResume = true;
    return currentTrack();
  } catch (err) {
    console.warn("Couldn't restore playback state", err);
    return null;
  }
}

export const player = {
  onTrackChange: null, // callback(item) set by ui/playerUI.js
  onPlayStateChange: null, // callback(isPlaying) set by ui/playerUI.js
  onTimeUpdate: null, // callback(currentTime, duration) set by ui/playerUI.js
  onStatus: null, // callback(message) set by ui/playerUI.js, used for loading/error feedback
  onShuffleRepeatChange: null, // callback(shuffleOn, repeatMode) set by ui/playerUI.js
  onRealTags: null, // callback({artist, album, title}) set by ui/playerUI.js — real ID3 data for the current track
};

const MEDIA_ERROR_NAMES = {
  1: "aborted",
  2: "network error",
  3: "decode error (unsupported format?)",
  4: "source not supported",
};

function buildOrder(startIndex) {
  const indices = queue.map((_, i) => i);
  if (shuffleOn) {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const pos = indices.indexOf(startIndex);
    if (pos > 0) {
      indices.splice(pos, 1);
      indices.unshift(startIndex);
    }
  }
  playOrder = indices;
  orderPos = playOrder.indexOf(startIndex);
}

// items: array of track objects. startIndex: which one to start playing.
export function setQueue(items, startIndex) {
  queue = items;
  queueIndex = startIndex;
  buildOrder(startIndex);
  syncNativeQueue(queue, playOrder, orderPos, repeatMode);
}

// Appends tracks to the END of the upcoming queue (after everything already
// lined up), without disturbing what's currently playing — the standard
// "Add to Queue" action, as opposed to setQueue() above which replaces
// everything. Appending to playOrder rather than rebuilding it also means
// this doesn't reshuffle whatever's already queued, shuffle on or not.
// If nothing's playing/queued yet, there's nothing to append after, so this
// just starts playing from the first added track instead — matching what
// tapping any of them individually would do in that state.
export function addToQueue(tracks) {
  if (!tracks || !tracks.length) return;
  if (queue.length === 0) {
    setQueue(tracks, 0);
    playCurrent();
    return;
  }
  const startLength = queue.length;
  queue = queue.concat(tracks);
  playOrder = playOrder.concat(tracks.map((_, i) => startLength + i));
  syncNativeQueue(queue, playOrder, orderPos, repeatMode);
}

export function toggleShuffle() {
  shuffleOn = !shuffleOn;
  buildOrder(queueIndex);
  syncNativeQueue(queue, playOrder, orderPos, repeatMode);
  player.onShuffleRepeatChange && player.onShuffleRepeatChange(shuffleOn, repeatMode);
}

export function cycleRepeat() {
  repeatMode = repeatMode === "off" ? "all" : repeatMode === "all" ? "one" : "off";
  syncNativeRepeatMode(repeatMode);
  player.onShuffleRepeatChange && player.onShuffleRepeatChange(shuffleOn, repeatMode);
}

export async function playCurrent() {
  const item = currentTrack();
  if (!item) return;
  // The queue holds its own copy of each track (see slimTrack/savePlaybackState
  // below), frozen at whatever moment it was last saved -- often before the
  // background indexer or the PC-made artists file had gotten to that song. A
  // session that mostly skips within one already-restored queue (rather than
  // re-opening a folder view, which pulls fresh objects from libraryTracks)
  // would otherwise keep showing that stale "no artist yet" snapshot forever,
  // never seeing the real tag even after it's long since been read. Patching
  // it onto the queue's own object here means it also gets saved correctly
  // next time, instead of only fixing the display this one time.
  if (!item.audio || !item.audio.artist) {
    const live = libraryTracks.find((t) => t.id === item.id);
    if (live && live.audio && live.audio.artist) item.audio = live.audio;
  }
  setWantsToPlay(true);
  const myGeneration = ++playGeneration;
  const isStillCurrent = () => playGeneration === myGeneration;

  // Only apply a restored position if we're playing the exact track it was
  // saved for -- next/previous or a different song first should start at 0.
  const resumeAt = hasPendingResume && queueIndex === pendingResumeIndex ? pendingResumePosition : 0;
  hasPendingResume = false;

  // Recorded immediately, before we know this attempt succeeds -- otherwise
  // a track that fails to load (a network drop mid auto-advance) leaves the
  // on-disk state pointing at whatever the *previous* track was.
  savePlaybackState(resumeAt);

  // Kick off the cover-art fetch immediately, in parallel with the download
  // URL fetch below, instead of waiting until after playback starts — this
  // is what actually determines how fast the art appears in the UI.
  if (!isNative()) getThumbnailUrl(item.id); // the phone has its own cover store (data/covers.js)
  const peekPos = orderPos + 1 < playOrder.length ? orderPos + 1 : repeatMode === "all" ? 0 : -1;
  if (peekPos >= 0) {
    const nextItem = queue[playOrder[peekPos]];
    if (nextItem) {
      if (!isNative()) getThumbnailUrl(nextItem.id); // pre-warm cache so skipping feels instant
      prefetchDownloadUrl(nextItem); // keeps auto-advance working screen-off — see player/prefetch.js
      prefetchNextTrackBlob(nextItem, item.id); // same goal, stronger guarantee (no-ops on native — see prefetch.js); item.id spares THIS track's own already-prefetched blob, about to be read just below
    }
  }

  try {
    player.onStatus && player.onStatus(`Loading "${item.name}"…`);

    // A prefetched URL/blob only gets used on the very first attempt — if
    // actually playing it fails, that prefetch is exactly as suspect as a
    // fresh fetch would be (both need live network to stream), so every
    // retry after that always asks OneDrive for a genuinely new one.
    let attemptNumber = 0;
    let id3Promise = null;
    await retryWithBackoff(
      async () => {
        if (!isStillCurrent()) return;
        let url = null;
        let usedBlobUrl = null;
        if (attemptNumber === 0) {
          // Never populated on native (see prefetchNextTrackBlob in
          // prefetch.js) — this always misses there, falling straight
          // through to the plain URL prefetch below.
          url = takePrefetchedBlobUrl(item.id);
          if (url) usedBlobUrl = url;
          else url = takePrefetchedUrl(item.id);
        }
        attemptNumber++;
        if (!url) url = await getDownloadUrl(item);
        if (!isStillCurrent()) return;
        if (!url) throw new Error("No download URL returned by OneDrive for this file");

        // Native engine only — load() builds its MediaItem (and whatever it
        // hands the Bluetooth/car display) from whatever metadata is given
        // right then, not from a later correction — reported as the car's
        // display showing no title/artist/duration at all. Giving it the
        // same filename/item.audio-derived guess updateMediaSessionMetadata()
        // uses means AVRCP has something correct from the very first
        // moment, with the real ID3 tags (if any) upgrading it moments
        // later via setNowPlayingMetadata() exactly as before.
        if (audioEl.setPendingMetadata) audioEl.setPendingMetadata(basicMetadataFor(item));
        audioEl.src = url;
        // Before play(), not after -- NativeAudioElement.play() reads
        // currentTime right then to tell native where to start (set later,
        // every resume used to start at 0 then jump). Re-applied each retry
        // since src = url resets it to 0 every time.
        if (resumeAt > 0) audioEl.currentTime = resumeAt;
        // Safe to revoke now — audioEl.src was reassigned above, so nothing
        // still references the previous blob (if any).
        if (currentBlobUrl && currentBlobUrl !== usedBlobUrl) URL.revokeObjectURL(currentBlobUrl);
        currentBlobUrl = usedBlobUrl;
        playStartedAt = Date.now();

        // Kick off the real-tag read (including embedded cover art) as soon
        // as we have the URL, in parallel with playback starting — only for
        // this one track, never for list rows. Not awaited here so it
        // doesn't delay playback.
        id3Promise = readId3Tags(url);

        // This is the actual step that was never retried before — a
        // prefetched URL fetched successfully while you still had signal
        // doesn't mean streaming it will succeed once you don't. .play()
        // rejecting here (e.g. Chrome's "Failed to load because no
        // supported source was found") is what auto-advancing to the next
        // track while offline actually hits, since that track's URL is
        // usually already prefetched from before the connection dropped.
        await audioEl.play();
        // Deliberately set only once .play() has actually resolved, not
        // right after audioEl.src is assigned — resumePlayback() trusts
        // loadedTrackId === current.id to mean "already good, just needs a
        // nudge" and skips the full reload (so it also skips re-firing
        // onTrackChange/updateMediaSessionMetadata below). Setting it earlier
        // meant a track whose .play() call itself failed (exactly what
        // happens retrying through a real network drop) still left
        // loadedTrackId pointing at it — so the "online" listener's
        // resumePlayback() call would see a false match, skip playCurrent()
        // entirely, and call bare audioEl.play() instead: audio could end up
        // actually resuming (if the network happened to be back by then)
        // while the mini-player/notification stayed stuck on the previous
        // track, since only playCurrent()'s own success path below updates them.
        loadedTrackId = item.id;
      },
      {
        maxAttempts: 8,
        maxDelayMs: 30000,
        // A 404 means OneDrive no longer has this file: retrying can't bring it back.
        shouldRetry: (err) => !(err && err.status === 404),
        onRetry: (attempt) => {
          if (isStillCurrent()) player.onStatus && player.onStatus(`Connection trouble — retrying "${item.name}" (${attempt})…`);
        },
      }
    );
    if (!isStillCurrent()) return; // you skipped to something else while this was retrying
    player.onStatus && player.onStatus("");
    updateMediaSessionMetadata(item);
    player.onTrackChange && player.onTrackChange(item);
    savePlaybackState();

    id3Promise.then((tags) => applyRealTags(item, tags));
  } catch (err) {
    if (err && err.status === 404) {
      // The file was deleted in OneDrive: drop it from the library and move on,
      // instead of leaving an error on screen for a song that can't be played.
      forgetTrack(item.id);
      player.onStatus && player.onStatus(`Removed "${item.name.replace(/.[^/.]+$/, "")}" — it's no longer in OneDrive`);
      if (isStillCurrent()) playNext();
      return;
    }
    // A newer playCurrent() already took over (e.g. the native engine's own
    // load()/play() rejecting an old, now-irrelevant attempt with "Superseded
    // by a newer load/play call" — see NativePlayerPlugin.java) — nothing
    // here is wrong, there's just nothing left to log, show, or retry for an
    // attempt nobody's waiting on anymore. Confirmed on-device: without this
    // check, every rapid skip logged a spurious "Playback failed" and could
    // still kick off a pointless retry-with-backoff cycle for a request that
    // was already obsolete the moment it failed.
    if (!isStillCurrent()) return;
    console.error("Playback failed", err);
    const isAutoplayBlock = err && err.name === "NotAllowedError";
    const detail = isAutoplayBlock ? "browser blocked autoplay — tap play again" : (err && err.message) || String(err);
    player.onStatus && player.onStatus(`Couldn't play "${item.name}": ${detail}`);
    setWantsToPlay(false); // every retry attempt (see retryWithBackoff above) already failed — nothing left to protect
    // An autoplay block isn't a network problem — the connection is fine, the
    // browser is just refusing to play without a fresh user gesture, and
    // auto-resuming on "online" wouldn't have one either. Every other failure
    // here (the overwhelming majority — getDownloadUrl/audioEl.play() both
    // need live network) is exactly what the "online" listener above exists
    // to recover from automatically.
    if (!isAutoplayBlock) playbackNeedsNetworkRecovery = true;
  }
}

// Jump straight to a specific track within the current queue (e.g. user
// tapped a row in a list).
export async function playIndex(index) {
  if (index < 0 || index >= queue.length) return;
  queueIndex = index;
  orderPos = playOrder.indexOf(index);
  if (orderPos === -1) buildOrder(index);
  syncNativeQueue(queue, playOrder, orderPos, repeatMode);
  await playCurrent();
}

// Resumes playback, recovering a stuck/stale audioEl first if needed —
// loadedTrackId not matching the current queue item means audioEl doesn't
// actually hold the track we think should be playing (e.g. a skip attempted
// while offline never got past fetching the URL). audioEl.error is the other
// trigger: a mid-playback network drop is currently being retried in the
// background (see the "error" listener below), and loadedTrackId still
// matching in that state doesn't mean anything — the element is genuinely
// broken right now regardless. Calling .play() on either is a silent no-op;
// reloading via playCurrent() is the only thing that can actually recover it.
function resumePlayback() {
  setWantsToPlay(true);
  const current = currentTrack();
  if (current && (loadedTrackId !== current.id || audioEl.error)) {
    if (audioEl.error) {
      // Stash wherever we actually are (including anywhere just seeked to —
      // see seekTo() below) so playCurrent()'s own resume logic picks it back
      // up instead of restarting the track from 0. This also means tapping
      // Play/dragging the seek bar while a background retry is already in
      // flight supersedes it (playCurrent() mints a new playGeneration) and
      // starts fresh immediately, instead of silently waiting out whatever's
      // left of that retry's backoff schedule.
      pendingResumeIndex = queueIndex;
      pendingResumePosition = audioEl.currentTime;
      hasPendingResume = true;
    }
    playCurrent();
    return;
  }
  audioEl.play();
}

// Routes every explicit "stop the music" path (in-app button, lock-screen /
// notification pause) through here. Doesn't drop wantsToPlay immediately —
// see pauseWithGrace() in core/playbackIntent.js for why a plain pause still
// needs to survive for a while, so a remote Play (car stereo, lock screen)
// keeps working after the app goes to the background.
function userPause() {
  pauseWithGrace();
  audioEl.pause();
  if (audioEl.error) {
    // Currently mid-network-recovery — an explicit pause should actually
    // stop it, not let a background retry silently resume playback later
    // behind your back. Bumping playGeneration supersedes whatever retry is
    // in flight (both retry loops check it before doing anything); the next
    // isStillCurrent() check they hit just quietly no-ops instead of reviving
    // playback. Also drops the stale "retrying" toast — you don't need to
    // keep seeing that for something you just told it to stop.
    ++playGeneration;
    player.onStatus && player.onStatus("");
  }
}

export function playPause() {
  if (hasPendingResume) {
    playCurrent(); // nothing loaded yet after a restore — actually start playback
    return;
  }
  if (audioEl.paused) resumePlayback();
  else userPause();
}

// Moves orderPos by `delta` within playOrder, honoring repeat-all wraparound.
// Returns false if there's nowhere to go (e.g. end of queue with repeat off).
function advanceOrderPos(delta) {
  let pos = orderPos + delta;
  if (pos < 0) {
    if (repeatMode === "all") pos = playOrder.length - 1;
    else return false;
  } else if (pos >= playOrder.length) {
    if (repeatMode === "all") pos = 0;
    else return false;
  }
  orderPos = pos;
  queueIndex = playOrder[orderPos];
  return true;
}

// On native, a thin pass-through to NativePlayerPlugin.requestNext() -- same method hardware/notification presses reach.
export function playNext() {
  const plugin = nativePlayerPlugin();
  if (plugin) {
    armPendingAdvanceFeedback(player.onStatus);
    return plugin.next();
  }
  if (advanceOrderPos(1)) playCurrent();
  else setWantsToPlay(false); // end of queue, repeat off — nothing left to protect
}

export function playPrevious() {
  const plugin = nativePlayerPlugin();
  if (plugin) {
    armPendingAdvanceFeedback(player.onStatus);
    return plugin.previous();
  }
  if (audioEl.currentTime > 3) audioEl.currentTime = 0; // restart current track, like most players
  else if (advanceOrderPos(-1)) playCurrent();
}

// Reconciles JS's bookkeeping after native already loaded+started `itemId` on its own.
function applyNativeTrackChange({ itemId, position, url, positionMs }) {
  clearPendingAdvanceFeedback(player.onStatus);
  if (position == null || position < 0 || position >= playOrder.length) return;
  const candidateIndex = playOrder[position]; // verified before committing, mirrors NativeQueueManager's own split
  const item = queue[candidateIndex];
  if (!item || item.id !== itemId) return;
  orderPos = position;
  queueIndex = candidateIndex;
  loadedTrackId = itemId;
  // positionMs (only from reconcile()) is native's fresh position -- audioEl.currentTime can still be stale right after waking up.
  savePlaybackState(positionMs != null ? positionMs / 1000 : undefined);
  player.onTrackChange && player.onTrackChange(item);
  if (url) readId3Tags(url).then((tags) => applyRealTags(item, tags)); // real artist/album over the filename guess
}

// Pushes real embedded-ID3 title/artist/album over the filename guess -- shared by playCurrent() and applyNativeTrackChange().
function applyRealTags(item, tags) {
  if (!tags || currentTrack() !== item) return;
  let pictureUrl = null;
  if (tags.picture && tags.picture.bytes && tags.picture.bytes.length > 0) {
    if (currentArtBlobUrl) URL.revokeObjectURL(currentArtBlobUrl);
    const blob = new Blob([tags.picture.bytes], { type: tags.picture.mimeType || "image/jpeg" });
    pictureUrl = URL.createObjectURL(blob);
    currentArtBlobUrl = pictureUrl;
  }
  if (!tags.artist && !tags.album && !tags.title && !pictureUrl) return;
  const title = tags.title || item.name.replace(/\.[^/.]+$/, "");
  const artist = tags.artist || (item.audio && item.audio.artist) || libraryArtistFor(item.id) || "Unknown Artist"; // never "" -- see basicMetadataFor's own comment
  const album = tags.album || (item.audio && item.audio.album) || "";
  cacheRealTags(item, { title, artist, album });
  if (audioEl.setNowPlayingMetadata) audioEl.setNowPlayingMetadata({ title, artist, album });
  if ("mediaSession" in navigator && navigator.mediaSession.metadata) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title, artist, album,
      artwork: pictureUrl ? [{ src: pictureUrl, sizes: "512x512", type: tags.picture.mimeType }] : [],
    });
  }
  // Native artwork skipped: can't turn a blob: URL into a Bitmap (only http/base64).
  const native = nativeMediaSession();
  if (native) native.setMetadata({ title, artist, album, artwork: [] });
  updateCarMetadata(title, artist, album, isFinite(audioEl.duration) ? audioEl.duration * 1000 : 0);
  player.onRealTags && player.onRealTags({ ...tags, pictureUrl });
}

// Whether playNext() would move to a different track (unlike getUpcomingTracks(), doesn't special-case repeat-one -- that's only for the Up Next display).
export function hasNextTrack() {
  return playOrder.length > 1 && (repeatMode === "all" || orderPos < playOrder.length - 1);
}

// Pure lookahead over playOrder/queue — both already sit in memory (the
// queue was built from a folder/search/playlist that's already loaded, and
// shuffle order is computed once by buildOrder), so this is just array
// indexing with no network call and no measurable cost either way.
export function getUpcomingTracks(maxCount) {
  // Repeat-one plays only the current song again — there's nothing else
  // "up next" to show, so this is deliberately empty rather than [current].
  if (repeatMode === "one") return [];
  const currentId = currentTrack() && currentTrack().id;
  const upcoming = [];
  const limit = Math.min(maxCount, playOrder.length - 1);
  let pos = orderPos;
  for (let i = 0; i < limit; i++) {
    pos++;
    if (pos >= playOrder.length) {
      if (repeatMode === "all") pos = 0;
      else break;
    }
    const track = queue[playOrder[pos]];
    // Position-based skip (starting past orderPos) already excludes the
    // current track under normal play; this id check is the belt-and-
    // suspenders guard for repeat-all wraparound landing back on it.
    if (track && track.id !== currentId) upcoming.push(track);
  }
  return upcoming;
}

// Commits a drag-reorder of the "Up Next" list (enableQueueDragReorder in ui/detailOverlay.js)
// — orderedQueueIndices is the new order for everything after the current
// track. History (orderPos and anything before it) is left untouched.
// Session-only, same as shuffle order itself: never persisted.
export function setUpcomingOrder(orderedQueueIndices) {
  playOrder = playOrder.slice(0, orderPos + 1).concat(orderedQueueIndices);
  syncNativeQueue(queue, playOrder, orderPos, repeatMode);
}

export function seekTo(seconds) {
  audioEl.currentTime = seconds;
  if (audioEl.error) {
    // Broken/mid-network-recovery — setting currentTime above on a genuinely
    // errored element isn't reliable on its own, so make the seek actually
    // count: force an immediate fresh reconnect at this position via
    // resumePlayback() (which stashes it for playCurrent() to pick up)
    // instead of leaving it to a backoff retry that might not check in again
    // for up to another 30s, and drop the stale "retrying" toast since
    // dragging the seek bar is a clear enough sign you're here and want this
    // to work now.
    player.onStatus && player.onStatus("");
    resumePlayback();
  }
}

// Clears all in-memory playback state — used on sign-out so the mini-player
// and queue don't keep showing the previous session's (or previous account's)
// track through a sign-out/sign-in cycle. Storage-level state (lastPlaybackState)
// is cleared separately by the caller; this only handles the live runtime state.
export function resetPlayer() {
  setWantsToPlay(false);
  // Native engine only: pause()/removeAttribute("src")/load() below only
  // ever touch this module's own JS state (see NativeAudioElement) -- stop()
  // is what actually tells the native engine to let go of whatever's
  // loaded, instead of leaving the previous (possibly now signed-out)
  // account's track sitting paused in the foreground notification/lock-
  // screen session indefinitely.
  if (audioEl.stop) audioEl.stop();
  audioEl.pause();
  audioEl.removeAttribute("src");
  audioEl.load();
  queue = [];
  queueIndex = -1;
  playOrder = [];
  orderPos = -1;
  loadedTrackId = null;
  hasPendingResume = false;
  pendingResumeIndex = -1;
  pendingResumePosition = 0;
  if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
  currentBlobUrl = null;
  if (currentArtBlobUrl) URL.revokeObjectURL(currentArtBlobUrl);
  currentArtBlobUrl = null;
  clearAllPrefetches();
}

// Recovers from two distinct causes the same way (refetch a fresh stream URL,
// seek back to where we were, resume): a downloadUrl (valid ~1hr) expiring
// mid-playback, and a genuine network drop/bad signal — MEDIA_ERR_NETWORK.
// Retried with backoff rather than once, since a flaky signal (as opposed to
// navigator.onLine actually going false) usually needs a few attempts spread
// over time to ride out, not just one immediate retry.
audioEl.addEventListener("error", async () => {
  clearPendingAdvanceFeedback(player.onStatus); // this handler owns status messaging from here on
  const item = currentTrack();
  if (!item) return;
  // Same generation token playCurrent() uses — an item-reference check
  // alone would wrongly consider this recovery "still relevant" if you
  // navigate away and back to this exact track while it's retrying.
  const myGeneration = ++playGeneration;
  const isStillCurrent = () => playGeneration === myGeneration;
  const elapsedMs = Date.now() - playStartedAt;
  // MEDIA_ERR_NETWORK (2) is the "expected" code for this, but a total loss
  // of connectivity (airplane mode, not just a flaky signal) often gets
  // reported as MEDIA_ERR_SRC_NOT_SUPPORTED (4) instead — the browser can't
  // tell "genuinely bad file" from "couldn't even check because there's no
  // network," and defaults to the more generic error. Since these URLs are
  // always valid Graph-issued links (the format never actually changes
  // between plays), a code-4 error here is safe to treat as retryable too.
  const isNetworkError = audioEl.error && (audioEl.error.code === 2 || audioEl.error.code === 4);
  const resumeAt = audioEl.currentTime;

  if (elapsedMs > 50 * 60 * 1000 || isNetworkError) {
    try {
      await retryWithBackoff(
        async () => {
          if (!isStillCurrent()) return; // superseded by a newer playCurrent()/recovery — nothing left to do
          const freshUrl = await refreshDownloadUrl(item.id);
          if (!isStillCurrent()) return;
          audioEl.src = freshUrl;
          audioEl.currentTime = resumeAt;
          playStartedAt = Date.now();
          await audioEl.play();
        },
        {
          maxAttempts: 8,
          maxDelayMs: 30000,
          onRetry: (attempt) => {
            if (isStillCurrent()) player.onStatus && player.onStatus(`Connection trouble — retrying "${item.name}" (${attempt})…`);
          },
        }
      );
      if (isStillCurrent()) player.onStatus && player.onStatus("");
    } catch (err) {
      console.error("Failed to recover playback after repeated retries", err);
      if (isStillCurrent()) {
        player.onStatus && player.onStatus(`Couldn't reconnect to play "${item.name}": ${err.message || err}`);
        // Marks audioEl as no longer trustworthy for this track — resumePlayback()
        // checks this and will reload from scratch via playCurrent() instead of
        // silently no-op'ing on the still-broken element next time Play is pressed.
        loadedTrackId = null;
        setWantsToPlay(false); // genuinely given up — no point keeping the WebView pinned awake for this
        playbackNeedsNetworkRecovery = true; // this whole branch only runs for network-shaped errors — see isNetworkError above
      }
    }
  } else {
    const name = MEDIA_ERROR_NAMES[audioEl.error && audioEl.error.code] || "unknown error";
    console.error("Audio element error", audioEl.error);
    if (isStillCurrent()) {
      player.onStatus && player.onStatus(`Playback error (${name}) for "${item.name}"`);
      loadedTrackId = null;
      setWantsToPlay(false);
    }
  }
});

// Without this, a Bluetooth car head unit (AVRCP) or lock-screen widget has
// no way to know the track's duration/position — playbackState alone only
// says playing-vs-paused, not where in the song you are, so those displays
// either show a frozen 0:00 or don't update at all. Web MediaSession and the
// native plugin each have their own setPositionState; called on every
// timeupdate tick (~4x/sec) plus at play/pause/seek so the anchor is always
// fresh, matching what Chrome/Android actually use to interpolate the
// running clock between updates.
function updatePositionState() {
  if (!audioEl.duration || !isFinite(audioEl.duration)) return;
  const state = {
    duration: audioEl.duration,
    // audioEl.playbackRate is the speed multiplier for WHEN it's playing —
    // it stays 1 even while genuinely paused, since pausing doesn't change
    // that property. Passing it unconditionally is what caused the
    // notification/car display to keep extrapolating time forward while
    // paused or stopped: the OS was being told "position is still advancing
    // at 1x" regardless of actual state. 0 here means "not advancing."
    playbackRate: audioEl.paused ? 0 : audioEl.playbackRate || 1,
    position: Math.min(audioEl.currentTime, audioEl.duration),
  };
  if ("mediaSession" in navigator && "setPositionState" in navigator.mediaSession) {
    try {
      navigator.mediaSession.setPositionState(state);
    } catch {
      // Throws if position is transiently out of range (e.g. mid-src-swap) — harmless.
    }
  }
  const native = nativeMediaSession();
  if (native) native.setPositionState(state);
}

// Android's priority for a media session quietly lapses after it's sat
// unchanged for a while — after that, the OS stops forwarding remote Play
// commands (a Bluetooth car stereo, the lock screen) to this app at all.
// Confirmed on a real car stereo: during an extended pause, the truck's own
// Play button stops doing anything, while the app itself is completely fine
// the whole time — tapping Play in the app always works, and doing that also
// immediately makes the truck's button start working again. That's the OS
// quietly dropping this app as "the" session to route remote commands to,
// not anything freezing. Re-announcing the current state every minute, for as
// long as playback is intended to be on (actually playing, or within the
// post-pause grace window — see wantsToPlay in core/playbackIntent.js), keeps
// the session fresh enough that the OS keeps routing commands here.
//
// While genuinely playing, updatePositionState() already does this on every
// timeupdate tick — the position itself keeps moving, which is what actually
// matters here (see the next paragraph). The interesting case is PAUSED: the
// native Android plugin (@jofr/capacitor-media-session) only re-posts the
// session to Android when something it tracks actually changes —
// MediaSessionService.setPosition()/setPlaybackState() both diff against the
// previous value and silently no-op a repeat of the same one (confirmed by
// reading that plugin's source, and on a real device: `dumpsys media_session`
// showed the session's own last-updated timestamp never moving while this
// re-sent an unchanged "still paused" state every minute). So a paused tick
// nudges the reported position by an imperceptible alternating millisecond —
// nothing anyone could ever notice on a frozen progress bar — specifically so
// the plugin sees a real change and actually re-posts to Android, instead of
// dropping the no-op update like it would a literal repeat.
const SESSION_HEARTBEAT_MS = 60 * 1000;
let sessionHeartbeatPauseJitterMs = 0;
function sessionHeartbeat() {
  if (wantsToPlay) {
    const state = audioEl.paused ? "paused" : "playing";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = state;
    nativeMediaSession() && nativeMediaSession().setPlaybackState({ playbackState: state });
    updateCarPlaybackState(state === "playing", audioEl.currentTime * 1000);
    if (audioEl.paused && audioEl.duration && isFinite(audioEl.duration)) {
      sessionHeartbeatPauseJitterMs = sessionHeartbeatPauseJitterMs ? 0 : 1;
      const position = Math.min(audioEl.currentTime + sessionHeartbeatPauseJitterMs / 1000, audioEl.duration);
      const jitteredState = { duration: audioEl.duration, playbackRate: 0, position };
      if ("mediaSession" in navigator && "setPositionState" in navigator.mediaSession) {
        try {
          navigator.mediaSession.setPositionState(jitteredState);
        } catch {
          // Throws if position is transiently out of range (e.g. mid-src-swap) — harmless.
        }
      }
      const native = nativeMediaSession();
      if (native) native.setPositionState(jitteredState);
    } else {
      updatePositionState();
    }
  }
  setTimeout(sessionHeartbeat, SESSION_HEARTBEAT_MS);
}
sessionHeartbeat();

audioEl.addEventListener("play", () => {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  nativeMediaSession() && nativeMediaSession().setPlaybackState({ playbackState: "playing" });
  updateCarPlaybackState(true, audioEl.currentTime * 1000);
  updatePositionState();
  player.onPlayStateChange && player.onPlayStateChange(true);
});
audioEl.addEventListener("pause", () => {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  // Also fires on natural track-end (the spec fires "pause" just before
  // "ended") — capacitor.config.json sets foregroundService: "always" so
  // this does NOT tear down the Android foreground service the way the
  // plugin's default "only during playback" mode would; it only updates the
  // notification's play/pause icon.
  nativeMediaSession() && nativeMediaSession().setPlaybackState({ playbackState: "paused" });
  updateCarPlaybackState(false, audioEl.currentTime * 1000);
  updatePositionState();
  player.onPlayStateChange && player.onPlayStateChange(false);
  savePlaybackState();
});
audioEl.addEventListener("seeked", updatePositionState);
audioEl.addEventListener("ended", () => {
  // Native already decided and acted on this itself (see NativePlayerPlugin.java).
  if (nativePlayerPlugin()) return;
  if (repeatMode === "one") {
    audioEl.currentTime = 0;
    audioEl.play();
    return;
  }
  playNext();
});
audioEl.addEventListener("timeupdate", () => {
  player.onTimeUpdate && player.onTimeUpdate(audioEl.currentTime, audioEl.duration || 0);
  updatePositionState();
  // Throttled periodic save so an abrupt kill (not a clean pause) still
  // leaves a reasonably fresh resume position, without writing on every tick.
  const now = Date.now();
  if (now - lastStateSaveAt > 15000) {
    lastStateSaveAt = now;
    savePlaybackState();
  }
});

// Mobile browsers often don't fire a clean pause/beforeunload when a tab is
// backgrounded or killed — this is the more reliable "about to lose it" signal.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") savePlaybackState();
});
// Belt-and-suspenders alongside visibilitychange above — Android WebViews
// don't consistently fire the same lifecycle events for every way an app can
// go away (backgrounding vs. being swiped out of Recents vs. the OS reclaiming
// it under memory pressure aren't guaranteed to all hit the same listener),
// and pagehide is the other one actually specified for "the page is going
// away," so having both covers more of that surface than either alone.
window.addEventListener("pagehide", () => savePlaybackState());

// Shared by updateMediaSessionMetadata() below and the native load() path in
// playCurrent() — the filename/item.audio-derived guess, before the real
// embedded ID3 tags (if any) resolve.
function basicMetadataFor(item) {
  return {
    title: item.name.replace(/\.[^/.]+$/, ""),
    artist: (item.audio && item.audio.artist) || libraryArtistFor(item.id) || "Unknown Artist", // never "" -- most AVRCP receivers freeze on the last real artist instead of clearing a blank one
    album: (item.audio && item.audio.album) || "", itemId: item.id, // itemId: lets native fetch the cover for the notification
  };
}

function updateMediaSessionMetadata(item) {
  const { title, artist, album } = basicMetadataFor(item);

  // Native engine only — not part of the real <audio> element's own
  // surface. load()/play() don't know the track's title/artist/album (they
  // only ever see a bare URL), so the native session briefly shows nothing
  // until this corrects it, moments after playback actually starts.
  if (audioEl.setNowPlayingMetadata) audioEl.setNowPlayingMetadata({ title, artist, album });

  // "play" goes through resumePlayback() rather than audioEl.play() directly
  // — that's what checks loadedTrackId and reloads via playCurrent() if the
  // element is stale/broken (e.g. a skip attempted while offline never
  // actually got loaded), so pressing Play from the lock screen/notification
  // after reconnecting can recover a stuck track too, not just the in-app button.
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album });
    navigator.mediaSession.setActionHandler("play", resumePlayback);
    navigator.mediaSession.setActionHandler("pause", userPause);
    navigator.mediaSession.setActionHandler("previoustrack", playPrevious);
    navigator.mediaSession.setActionHandler("nexttrack", playNext);
    navigator.mediaSession.setActionHandler("seekto", (details) => {
      if (details.seekTime != null) seekTo(details.seekTime);
    });
  }

  const native = nativeMediaSession();
  if (native) {
    native.setMetadata({ title, artist, album, artwork: [] });
    native.setActionHandler({ action: "play" }, resumePlayback);
    native.setActionHandler({ action: "pause" }, userPause);
    native.setActionHandler({ action: "previoustrack" }, playPrevious);
    native.setActionHandler({ action: "nexttrack" }, playNext);
    native.setActionHandler({ action: "seekto" }, (details) => {
      if (details.seekTime != null) seekTo(details.seekTime);
    });
  }
  updateCarMetadata(title, artist, album, isFinite(audioEl.duration) ? audioEl.duration * 1000 : 0);
}
