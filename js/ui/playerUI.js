// The player screens: mini player, full player, artwork, and how they react to
// what the player reports.

import { el } from "../core/dom.js";
import { isNative } from "../core/platform.js";
import { formatTime } from "../core/text.js";
import { findOnlineArtwork } from "../data/artwork.js";
import { hasCoverStore, isPhoneCover, storedCover } from "../data/covers.js";
import { forgetThumbnailUrl, getThumbnailUrl } from "../data/graph.js";
import { libraryArtistFor } from "../data/library.js";
import { audioEl, currentTrack, cycleRepeat, getUpcomingTracks, player, playNext, playPause, playPrevious, seekTo, toggleShuffle } from "../player/player.js";
import { openAddToPlaylistModal } from "./addToPlaylist.js";
import { tintForTrack, tintFromImage } from "./artTint.js";
import { refreshFavoriteButton } from "./favoriteButton.js";
import { deleteTrackWithConfirm } from "./trackActions.js";
import { paintFallbackArt } from "./fallbackArt.js";
import { NEXT_ICON, PAUSE_ICON, PLAY_ICON, PREV_ICON, REPEAT_ICON, REPEAT_ONE_ICON, SHUFFLE_ICON } from "./icons.js";
import { setScrollingText } from "./marquee.js";
import { describeAudioInfo } from "./moreMenu.js";
import { closeLyricsView, lyricsViewActive, provideRealTags, showLyricsForCurrentTrack, startTrackTags, updateActiveLyricsLine } from "./lyrics.js";
import { hideToast, showToast } from "./toast.js";
import { clearRowLoading, updateNowPlayingRows } from "./trackRow.js";
import { openUpNextView } from "./upNext.js";

// Only tried once neither OneDrive's thumbnail nor the file's own embedded
// picture panned out — a fixed delay rather than precisely sequencing two
// independent async checks, since both normally settle well within this.
// Covers found online (Apple's catalog) are loaded in CORS mode: that's what
// lets the page read their color, and every copy (preload, probe, the two
// <img>s) must use the same mode to share one download. OneDrive's own
// thumbnails don't allow CORS, so they stay in the normal mode.
const isOnlineCover = (url) => /mzstatic\.com/.test(url);

function setCorsMode(img, cors) {
  if (cors) img.crossOrigin = "anonymous";
  else img.removeAttribute("crossorigin");
}

// The notification and lock screen get the same cover as the app. The phone
// side finds most of them itself; a cover the app found on its own -- online,
// or inside the song file -- is handed over here. Readable images only (blob:
// or CORS). It's also kept on the phone for good, except for songs whose own
// picture just couldn't be checked yet (notYetChecked).
const COVER_HANDOFF_SIZE = 800;
const notYetChecked = new Set();
let handoffCanvas = null;

function sendCoverToNotification(itemId, img) {
  const p = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (!p || !p.setArtwork || !img.naturalWidth) return;
  try {
    const scale = Math.min(1, COVER_HANDOFF_SIZE / Math.max(img.naturalWidth, img.naturalHeight));
    if (!handoffCanvas) handoffCanvas = document.createElement("canvas");
    handoffCanvas.width = Math.round(img.naturalWidth * scale);
    handoffCanvas.height = Math.round(img.naturalHeight * scale);
    handoffCanvas.getContext("2d").drawImage(img, 0, 0, handoffCanvas.width, handoffCanvas.height);
    const data = handoffCanvas.toDataURL("image/jpeg", 0.85).split(",")[1];
    if (data) p.setArtwork({ itemId, data, save: !notYetChecked.has(itemId) }).catch(() => {});
  } catch {
    // Not readable after all: the notification keeps what it has.
  }
}

function applyRealArt(url, cors = isOnlineCover(url)) {
  setCorsMode(el.miniArt, cors);
  setCorsMode(el.fullArt, cors);
  el.miniArt.src = url;
  el.miniArt.classList.remove("hidden");
  el.miniArtFallback.classList.add("hidden");
  el.fullArt.src = url;
  el.fullArt.classList.remove("hidden");
  el.fullArtFallback.classList.add("hidden");
}

// Skips a same-folder cover image on purpose — that was tried and dropped
// (a folder mixing multiple artists/albums means "some image in this
// folder" is often the WRONG cover, not a good guess).
async function tryOnlineArtFallback(item) {
  if (currentTrack() !== item) return; // track changed since this was scheduled
  // Check what's actually on screen, not just whether OneDrive claimed to
  // have a thumbnail — a "found" thumbnail URL can still fail to load (that's
  // exactly why the error-fallback exists), so trusting that flag here was
  // skipping this check even when nothing had actually loaded.
  if (!el.fullArt.classList.contains("hidden")) return; // real art is genuinely showing

  try {
    const url = await onlineCoverFor(item);
    if (url && currentTrack() === item) {
      showArtWhenLoaded(url, item);
    }
  } catch (err) {
    console.error("Online art lookup failed", err);
  }
}

// Retriggers the CSS swap animation even on rapid consecutive track changes
// (e.g. spamming next/previous) — same remove/reflow/re-add trick as
// pulsePress(), since simply re-adding an already-present class wouldn't
// restart a CSS animation.
function pulseArtSwap(el) {
  el.classList.remove("art-swap-in");
  void el.offsetWidth;
  el.classList.add("art-swap-in");
}

// Shows a cover only once its picture has actually downloaded. Unhiding the
// <img> right away (as before) showed an empty dark box for however long the
// download took, which is the "album art goes black while loading" report;
// the colorful placeholder now stays up until the real picture is ready.
//
// If a cover doesn't load: an online cover is tried again without CORS (shown,
// just without its color), and a OneDrive cover once more with a fresh link
// (its link may have expired -- see getThumbnailUrl).
function showArtWhenLoaded(url, item, { cors = isOnlineCover(url), retried = false } = {}) {
  const probe = new Image();
  setCorsMode(probe, cors);
  probe.onload = () => {
    if (currentTrack() !== item) return;
    applyRealArt(url, cors);
    // The file's own picture or an online cover; OneDrive covers are tinted
    // natively and already reach the notification.
    const readable = url.startsWith("blob:") || cors;
    if (readable) {
      tintFromImage(item, probe);
      sendCoverToNotification(item.id, probe);
    }
  };
  probe.onerror = () => {
    if (currentTrack() !== item) return;
    if (isPhoneCover(url)) {
      tryOnlineArtFallback(item);
      return;
    }
    if (retried) {
      // A OneDrive cover whose fresh link failed too. (Never for an online
      // cover: that lookup would just return the same picture again.)
      if (!url.startsWith("blob:") && !isOnlineCover(url)) tryOnlineArtFallback(item);
      return;
    }
    if (cors) {
      showArtWhenLoaded(url, item, { cors: false, retried: true });
    } else if (!url.startsWith("blob:")) {
      forgetThumbnailUrl(item.id);
      getThumbnailUrl(item.id).then((fresh) => {
        if (currentTrack() !== item) return;
        if (fresh && fresh !== url) showArtWhenLoaded(fresh, item, { retried: true });
        else tryOnlineArtFallback(item); // OneDrive lists a cover it can't actually produce
      });
    } else {
      tryOnlineArtFallback(item);
    }
  };
  probe.src = url;
}

// The next songs' covers are fetched a few seconds into each song (on the phone
// the same songs it pre-downloads -- see NativePlayerPlugin's schedulePrecache
// -- and, like those, only once the current song has loaded; two on the web), so skipping shows the cover at once instead of waiting
// for it, even with no signal. A song with no cover in OneDrive gets its
// online cover looked up ahead of time too. Holding the loaded pictures keeps
// them in memory for when they're needed; only the last few are kept.
const COVER_PRELOAD_DELAY_MS = 6000;
const COVERS_AHEAD = 6; // with the phone's cover store: small, and kept for good
const preloadedCovers = new Map(); // itemId -> { url, img }
let coverPreloadTimer = null;

function onlineCoverFor(item) {
  const title = item.name.replace(/\.[^/.]+$/, "");
  const artist = (item.audio && item.audio.artist) || libraryArtistFor(item.id) || "";
  return findOnlineArtwork(title, artist);
}

function preloadCover(track, url) {
  const id = track.id;
  if (!url || preloadedCovers.has(id)) return;
  const img = new Image();
  const online = isOnlineCover(url);
  setCorsMode(img, online);
  // An online cover goes to the notification ahead of time too, so it's there
  // when the song changes even with the screen off (the page is paused then).
  if (online) img.onload = () => sendCoverToNotification(id, img);
  // Some songs have a cover listed in OneDrive that OneDrive can't actually
  // produce: found out here, ahead of time, so the online cover is ready instead.
  img.onerror = () => {
    if (preloadedCovers.get(id)?.img !== img) return;
    preloadedCovers.delete(id);
    if (!online) onlineCoverFor(track).then((found) => preloadCover(track, found));
  };
  img.src = url;
  preloadedCovers.set(id, { url, img });
  while (preloadedCovers.size > COVERS_AHEAD + 2) preloadedCovers.delete(preloadedCovers.keys().next().value);
}

// The phone's store first; only a song with no picture inside is looked up online.
async function preloadStoredCover(track) {
  const cover = await storedCover(track.id);
  if (cover.none) notYetChecked.delete(track.id);
  if (cover.url) preloadCover(track, cover.url);
  else if (cover.none) preloadCover(track, await onlineCoverFor(track));
}

function preloadUpcomingCovers() {
  if (hasCoverStore()) {
    for (const track of getUpcomingTracks(COVERS_AHEAD)) if (!preloadedCovers.has(track.id)) preloadStoredCover(track);
    return;
  }
  for (const track of getUpcomingTracks(2)) {
    if (preloadedCovers.has(track.id)) continue;
    getThumbnailUrl(track.id).then((url) => {
      if (url) preloadCover(track, url);
      else onlineCoverFor(track).then((online) => preloadCover(track, online));
    });
  }
}

function scheduleCoverPreload() {
  clearTimeout(coverPreloadTimer);
  coverPreloadTimer = setTimeout(preloadUpcomingCovers, COVER_PRELOAD_DELAY_MS);
}

// Signal back after a dead zone: fetch the covers that couldn't load -- the
// current song's (if it's still showing the placeholder) and the next two.
window.addEventListener("online", () => {
  const item = currentTrack();
  if (!item) return;
  scheduleCoverPreload();
  if (!el.fullArt.classList.contains("hidden")) return; // its cover is already showing
  tintForTrack(item);
  showCoverNow(item);
});

// The cover of a song that isn't just starting (app reopened, signal back).
function showCoverNow(item) {
  if (hasCoverStore()) {
    showStoredCover(item);
    return;
  }
  getThumbnailUrl(item.id)
    .then((url) => url || onlineCoverFor(item))
    .then((url) => {
      if (url && currentTrack() === item) showArtWhenLoaded(url, item);
    });
}

// Phone: straight from the cover store (instant once a song's cover has been
// found), and online only when the song has no picture of its own.
async function showStoredCover(item) {
  const cover = await storedCover(item.id, { now: true });
  if (currentTrack() !== item) return;
  if (cover.url || cover.none) notYetChecked.delete(item.id);
  else notYetChecked.add(item.id);
  if (cover.url) showArtWhenLoaded(cover.url, item);
  else tryOnlineArtFallback(item);
}

// Reopening the app: the last song's cover and its color come back too (see
// main.js's showRestoredTrackDisplay), without loading the song itself --
// just the one small picture.
export function showRestoredArt(item) {
  tintForTrack(item);
  scheduleCoverPreload(); // resuming this song isn't a song change, so start the upcoming covers here
  showCoverNow(item);
}

// The file's format under the progress bar ("MP3 · 320 kbps"), like Amazon's
// "SD" / "Dolby Atmos" label. Asked once per song, after it starts playing
// (the player only knows the format by then). Native only.
let qualityShownFor = null;

function refreshQualityLabel() {
  const track = currentTrack();
  const p = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (!p || !track || qualityShownFor === track.id) return;
  qualityShownFor = track.id;
  p.getAudioInfo()
    .then((info) => {
      if (currentTrack() === track) el.fullQuality.textContent = describeAudioInfo(info) || "";
    })
    .catch(() => {});
}

player.onTrackChange = (item) => {
  skipTrackArrived();
  clearRowLoading();
  refreshFavoriteButton();
  qualityShownFor = null;
  el.fullQuality.textContent = "";
  el.miniProgressFill.style.transform = "scaleX(0)";
  el.nowPlayingBar.classList.remove("hidden");
  pulseArtSwap(el.npArt);
  pulseArtSwap(el.fullPlayerArt);
  const title = item.name.replace(/\.[^/.]+$/, "");
  const artist = (item.audio && item.audio.artist) || libraryArtistFor(item.id) || "Unknown Artist"; // never "" -- matches basicMetadataFor()/applyRealTags() in player.js, which already needed this same fallback
  setScrollingText(el.nowPlayingTitle, title);
  el.nowPlayingArtist.textContent = artist;
  setScrollingText(el.fullTitle, title);
  el.fullArtist.textContent = artist;
  updateNowPlayingRows();
  // Keeps the Up Next view honest if the track changes while it's already
  // open (e.g. skipping via the lock-screen/notification controls) — without
  // this, the overlay's DOM is left over from whenever it was last opened,
  // so the newly-current track would still show up in the reorderable
  // "Next up" list wearing the now-playing highlight instead of moving up
  // into "Now Playing" where it belongs.
  if (!el.upNextOverlay.classList.contains("hidden")) openUpNextView();
  // Cleared here, set in onRealTags below once the real embedded tag read
  // resolves for THIS track — lyrics matching prefers this over
  // item.audio.artist (see fetchLyricsResult), since that's the exact
  // title/artist actually shown on screen, not OneDrive's lighter metadata.
  startTrackTags();

  el.miniArt.classList.add("hidden");
  el.miniArtFallback.classList.remove("hidden");
  el.fullArt.classList.add("hidden");
  el.fullArtFallback.classList.remove("hidden");
  paintFallbackArt(item);
  tintForTrack(item);
  scheduleCoverPreload();
  if (hasCoverStore()) showStoredCover(item);
  else showOneDriveCover(item);

  // Lyrics view (if open) follows track changes rather than snapping back to
  // album art — same behavior as Spotify/Apple Music when you skip tracks
  // while reading along.
  if (lyricsViewActive) showLyricsForCurrentTrack();
};

// Web version: OneDrive's thumbnail, then an online cover.
function showOneDriveCover(item) {
  setTimeout(() => tryOnlineArtFallback(item), 2500);
  getThumbnailUrl(item.id).then((url) => {
    if (currentTrack() !== item) return;
    // An online cover found ahead of time: this song has no cover in OneDrive,
    // or OneDrive's turned out broken while pre-loading. Shown right away.
    const preloaded = preloadedCovers.get(item.id);
    if (preloaded && (!url || isOnlineCover(preloaded.url))) {
      showArtWhenLoaded(preloaded.url, item);
      return;
    }
    if (!url) return;
    showArtWhenLoaded(url, item);

    // Also show the art on the lock-screen/notification media controls.
    if ("mediaSession" in navigator && navigator.mediaSession.metadata) {
      navigator.mediaSession.metadata.artwork = [{ src: url, sizes: "512x512", type: "image/jpeg" }];
    }
  });
}

// OneDrive's thumbnail metadata isn't always reliable (same gap we found
// with artist names) — sometimes it hands back a URL that doesn't actually
// load. Without this, a broken thumbnail would just sit there as the
// browser's native "broken image" icon instead of falling back to the
// colorful placeholder.
el.miniArt.addEventListener("error", () => {
  el.miniArt.classList.add("hidden");
  el.miniArtFallback.classList.remove("hidden");
});

el.fullArt.addEventListener("error", () => {
  el.fullArt.classList.add("hidden");
  el.fullArtFallback.classList.remove("hidden");
});

// The play/pause buttons show a spinner while a song is still being fetched,
// same as the notification's own control does. Driven entirely by signals the
// player already sends (onStatus/onPlayStateChange) -- nothing extra is polled.
let isPlaying = false;
let isLoading = false;

function renderPlayButtons() {
  for (const btn of [el.miniPlayPauseBtn, el.fullPlayPauseBtn]) {
    if (isLoading) btn.innerHTML = `<span class="spinner btn-spinner"></span>`;
    else btn.innerHTML = isPlaying ? PAUSE_ICON : PLAY_ICON;
  }
  // Same loading state on the album art (dimmed, spinner on top), so a skip
  // always visibly shows it's working, whether by button or by swipe.
  el.npArt.classList.toggle("art-loading", isLoading);
  el.fullPlayerArt.classList.toggle("art-loading", isLoading);
}

function setLoading(value) {
  if (isLoading === value) return;
  isLoading = value;
  renderPlayButtons();
  if (value) resetTimeDisplay();
}

// While a song loads, the bar and times start from 0:00 instead of showing
// where the previous song was (onTimeUpdate ignores updates until it plays).
function resetTimeDisplay() {
  el.fullCurrentTime.textContent = "0:00";
  el.fullDuration.textContent = "0:00";
  el.fullSeekBar.value = "0";
  el.miniProgressFill.style.transform = "scaleX(0)";
}

// Native Next/Previous load inside native code and never send a "Loading"
// status, so the spinner is started here and held until the NEW song is
// audibly playing -- not merely announced. Native answers a skip in one of two
// ways, both starting with onStatus("") (see clearPendingAdvanceFeedback):
//   - a new track: onTrackChange follows in the same tick, well before any
//     audio; the spinner then waits for the next "playing" state.
//   - nothing to load (same-track restart, end of queue): no onTrackChange
//     follows, so the spinner is dropped right away.
// Not done on the web: a no-op skip there sends nothing at all to clear it.
let skipPending = false; // skip tapped, not yet known whether a new track is coming
let skipSafetyTimer = null;

function endSkipWait() {
  skipPending = false;
  clearTimeout(skipSafetyTimer);
}

function markSkipLoading() {
  if (!isNative()) return;
  skipPending = true;
  clearTimeout(skipSafetyTimer);
  // Never leave a spinner up forever if an expected event somehow never arrives.
  skipSafetyTimer = setTimeout(() => {
    skipPending = false;
    setLoading(false);
  }, 30000);
  setLoading(true);
}

// Called from onTrackChange: the skip did produce a new track.
function skipTrackArrived() {
  if (skipPending) skipPending = false; // spinner stays until onPlayStateChange(true)
}

player.onPlayStateChange = (playing) => {
  isPlaying = playing;
  // While a skip is still unanswered, "playing" can only be about the old song.
  if (playing && !skipPending) {
    isLoading = false;
    clearTimeout(skipSafetyTimer);
  }
  renderPlayButtons();
  if (playing) refreshQualityLabel();
  // Drives the equalizer-bar animation (CSS) on every "now playing" row
  // anywhere in the DOM at once — a single toggle here instead of hunting
  // down and re-rendering each row individually whenever play/pause changes.
  document.body.classList.toggle("audio-paused", !playing);
};

// Toast rather than el.statusMsg (used below to be reserved for folder-load
// state) — el.statusMsg lives in the base view, underneath every overlay
// (Full Player included), so it's invisible during actual playback, which is
// exactly when this message matters. Toast is position:fixed above
// everything, so it's visible no matter what screen you're looking at.
// "Loading …" fires on every single track change (including normal
// skip/auto-advance, which is instant almost always) — toasting that too
// would pop up on every song. Only retry/error messages are worth
// interrupting for; routine loading has no toast at all.
//
// Persistent (no auto-hide) rather than a timed toast — a reconnect can take
// up to ~2 minutes across several retries, and a message that vanishes on
// its own 4-second timer partway through reads as "gave up" even though
// it's still actively retrying. It only goes away once onStatus("") fires
// (real success) or a new message replaces it.
player.onStatus = (message) => {
  if (!message) {
    hideToast();
    if (skipPending) {
      // Decided one tick later: by then onTrackChange has either claimed this
      // skip (keep spinning until it plays) or it was a no-op (stop now).
      setTimeout(() => {
        if (!skipPending) return;
        endSkipWait();
        setLoading(false);
      }, 0);
      return;
    }
    setLoading(false);
    return;
  }
  // Still working on it while loading or retrying; anything else is a final error.
  const stillTrying = message.startsWith("Loading") || message.startsWith("Connection trouble");
  if (!stillTrying) {
    endSkipWait();
    clearRowLoading();
  }
  setLoading(stillTrying);
  if (message.startsWith("Loading")) return;
  showToast(message, null);
};

player.onTimeUpdate = (current, duration) => {
  if (isLoading) return; // still the previous song's position (see resetTimeDisplay)
  el.fullCurrentTime.textContent = formatTime(current);
  // Time left, counting down (Amazon Music's style), not the total length.
  el.fullDuration.textContent = formatTime(Math.max(0, (duration || 0) - current));
  if (duration > 0) {
    el.fullSeekBar.value = String((current / duration) * 1000);
    // The mini player's thin progress line (transform only: no layout work).
    el.miniProgressFill.style.transform = `scaleX(${Math.min(1, current / duration)})`;
  }
  if (lyricsViewActive) updateActiveLyricsLine(current);
};

player.onShuffleRepeatChange = (shuffle, repeat) => {
  el.shuffleBtn.classList.toggle("active", shuffle);
  el.repeatBtn.classList.toggle("active", repeat !== "off");
  el.repeatBtn.innerHTML = repeat === "one" ? REPEAT_ONE_ICON : REPEAT_ICON;
};

// Fixed icons; play/pause and repeat are drawn by the functions above.
el.shuffleBtn.innerHTML = SHUFFLE_ICON;
el.repeatBtn.innerHTML = REPEAT_ICON;
el.fullPrevBtn.innerHTML = PREV_ICON;
el.fullNextBtn.innerHTML = NEXT_ICON;
el.miniPrevBtn.innerHTML = PREV_ICON;
el.miniNextBtn.innerHTML = NEXT_ICON;
renderPlayButtons();

// Real tag data read straight from the file (see id3.js) — only fires for
// whatever's currently playing, so it's safe to just overwrite the display.
player.onRealTags = (tags) => {
  if (tags.title) {
    setScrollingText(el.nowPlayingTitle, tags.title);
    setScrollingText(el.fullTitle, tags.title);
  }
  if (tags.artist) {
    el.nowPlayingArtist.textContent = tags.artist;
    el.fullArtist.textContent = tags.artist;
  }
  // The same picture is usually up already, straight from the phone's store.
  const coverShown = !el.fullArt.classList.contains("hidden") && isPhoneCover(el.fullArt.src);
  if (tags.pictureUrl && !coverShown) {
    notYetChecked.delete(currentTrack().id); // this IS the song's own picture
    showArtWhenLoaded(tags.pictureUrl, currentTrack());
  }

  // player.js only guarantees this fires for whatever's still current, so
  // it's safe to trust currentTrack() here (see the guard in playCurrent).
  provideRealTags(tags);
};

// Restarts the CSS press animation even on rapid repeat taps (removing then
// re-adding the class in the same tick wouldn't retrigger it — the reflow
// forces the browser to notice).
// Swipes go through these so they get exactly what the buttons get: the
// button's press animation, the loading spinner, then the skip itself.
export function skipForward() {
  pulsePress(el.miniNextBtn);
  pulsePress(el.fullNextBtn);
  markSkipLoading();
  playNext();
}

export function skipBack() {
  pulsePress(el.miniPrevBtn);
  pulsePress(el.fullPrevBtn);
  markSkipLoading();
  playPrevious();
}

function pulsePress(button) {
  button.classList.remove("btn-pressed");
  void button.offsetWidth;
  button.classList.add("btn-pressed");
}

el.miniPrevBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  pulsePress(el.miniPrevBtn);
  markSkipLoading();
  playPrevious();
});

el.miniPlayPauseBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  playPause();
});

el.miniNextBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  pulsePress(el.miniNextBtn);
  markSkipLoading();
  playNext();
});

el.fullPlayPauseBtn.addEventListener("click", playPause);

// Hold-to-seek (full player only — the mini bar has no room/time context for
// scrubbing feedback, same reasoning most players use). A quick tap still
// just skips a track, matching before. While held past the threshold, it
// scrubs instead. The actual seek is deliberately stepped (every
// HOLD_SEEK_INTERVAL_MS) rather than continuous — tracks stream from a
// remote URL here, not a local file, so a real seek re-buffers over the
// network; committing on every animation frame would hammer that instead of
// feeling smooth. Only wired up if the Pointer Events API exists (it does on
// everything this app targets) — skipped harmlessly otherwise, falling back
// to plain click-to-skip via the listener below.
const HOLD_SEEK_THRESHOLD_MS = 450;

const HOLD_SEEK_STEP_SECONDS = 3;

const HOLD_SEEK_INTERVAL_MS = 300;

function wireHoldToSeek(button, direction, tapAction) {
  let holdTimer = null;
  let seekInterval = null;
  let isSeeking = false;

  function beginHold() {
    const duration = audioEl.duration;
    if (!duration || !isFinite(duration)) return; // nothing loaded to scrub through
    isSeeking = true;
    button.classList.add("btn-holding");
    seekInterval = setInterval(() => {
      const next = Math.min(Math.max(audioEl.currentTime + direction * HOLD_SEEK_STEP_SECONDS, 0), audioEl.duration || 0);
      seekTo(next);
    }, HOLD_SEEK_INTERVAL_MS);
  }

  function endHold() {
    clearTimeout(holdTimer);
    holdTimer = null;
    clearInterval(seekInterval);
    seekInterval = null;
    if (!isSeeking) return false;
    button.classList.remove("btn-holding");
    isSeeking = false;
    return true; // was a hold-seek, not a tap
  }

  button.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(beginHold, HOLD_SEEK_THRESHOLD_MS);
  });
  button.addEventListener("pointerup", () => {
    if (!endHold()) {
      pulsePress(button);
      markSkipLoading();
      tapAction();
    }
  });
  button.addEventListener("pointercancel", endHold);
  button.addEventListener("pointerleave", endHold);
}

if (window.PointerEvent) {
  wireHoldToSeek(el.fullNextBtn, 1, playNext);
  wireHoldToSeek(el.fullPrevBtn, -1, playPrevious);
} else {
  el.fullNextBtn.addEventListener("click", () => {
    pulsePress(el.fullNextBtn);
    playNext();
  });
  el.fullPrevBtn.addEventListener("click", () => {
    pulsePress(el.fullPrevBtn);
    playPrevious();
  });
}

el.fullSeekBar.addEventListener("input", () => {
  const duration = audioEl.duration || 0;
  if (duration > 0) seekTo((Number(el.fullSeekBar.value) / 1000) * duration);
});

el.shuffleBtn.addEventListener("click", toggleShuffle);

el.repeatBtn.addEventListener("click", cycleRepeat);

export function openFullPlayer() {
  if (!currentTrack()) return;
  refreshFavoriteButton(); // Favorites may have changed from a playlist screen since
  el.fullPlayer.classList.remove("hidden");
}

export function closeFullPlayer() {
  el.fullPlayer.classList.add("hidden");
  // Reopening always starts back on album art, not wherever lyrics view was
  // left — avoids surprising state the next time this is opened.
  closeLyricsView();
}

el.fullPlayerCloseBtn.addEventListener("click", closeFullPlayer);

const addCurrentToPlaylist = () => {
  const track = currentTrack();
  if (track) openAddToPlaylistModal(track);
};
el.addToPlaylistBtn.addEventListener("click", addCurrentToPlaylist); // in the ⋯ menu
el.fullAddBtn.addEventListener("click", addCurrentToPlaylist); // round button under the controls

// No background list to refresh here (the full player isn't tied to one) —
// whichever list led here picks up the removal next time it loads/reloads,
// same gap as a dead-file removal leaving its row until the folder reloads.
el.fullPlayerDeleteBtn.addEventListener("click", () => {
  const track = currentTrack();
  if (track) deleteTrackWithConfirm(track);
});