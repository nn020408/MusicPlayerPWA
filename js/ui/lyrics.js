// The lyrics panel in the full player: shows the lyrics for the current song
// (synced lines follow the playback position). Finding them online, and keeping
// them on the phone, is data/lyrics.js.

import { el } from "../core/dom.js";
import { folderPathOf, libraryArtistFor } from "../data/library.js";
import { getLyricsForTrack, rejectLyrics, timedForThisRecording } from "../data/lyrics.js";
import { audioEl, currentTrack, getUpcomingTracks } from "../player/player.js";
import { showToast } from "./toast.js";
import { LOADER_HTML } from "./loader.js";

export let lyricsViewActive = false;

let currentLyrics = null; // { plain, synced: [{time,text}]|null, instrumental } for whatever's rendered now
let lineEls = []; // the synced lines' elements, by index
// The real embedded tag read (id3.js), captured in provideRealTags below —
// this is the exact title/artist actually shown on screen, and a more
// reliable match target than item.audio (OneDrive's lighter folder-listing
// metadata, which the lookup falls back to when this isn't set yet).
let currentRealTags = null;

// Reset per track in startTrackTags, resolved once in provideRealTags — lets a
// lyrics fetch that starts before the real tag arrives wait for it once
// instead of firing again reactively when it shows up (that was the
// double-fetch/double-"Loading lyrics…" bug).
let realTagsPromise = null;

let resolveRealTagsPromise = null;

let activeLyricsLineIndex = -1;

// Lyrics timed for a different recording are shown as plain text (see
// timedForThisRecording in data/lyrics.js).
let showingSynced = false; // the moving line is on screen (not plain text)
let renderedWithoutLength = false; // shown before the song's length was known

// Lets a manual read-ahead/read-back stick instead of snapping back to the
// current line every few seconds -- resets to on each time the panel is
// (re)opened, so a forgotten-about pause doesn't silently persist forever.
let lyricsAutoScroll = true;

// ---------- Following the song exactly ----------
// The phone reports the position only twice a second. Waiting for that made a
// line light up as much as half a second after it was sung, so instead the
// position is worked out from the last report and the clock, and the next line
// is switched on at its own moment.
const LINE_LEAD_S = 0.1; // a hair early reads as "on time"; late reads as lag
let anchor = { pos: 0, at: 0 };
let nextLineTimer = null;

function estimatedPosition() {
  if (audioEl.paused) return anchor.pos;
  return anchor.pos + ((performance.now() - anchor.at) / 1000) * (audioEl.playbackRate || 1);
}

// ---------- Scrolling ----------
// Touching the lyrics (to read ahead or back) pauses following for a few
// seconds after you let go, like Spotify does; the Auto-scroll button turns it
// off until the panel is opened again.
const TOUCH_HOLD_MS = 4000;
let touching = false;
let holdUntil = 0;
let holdTimer = null;

const followingNow = () => lyricsAutoScroll && !touching && Date.now() >= holdUntil;

// Only the lyrics box scrolls (scrollIntoView could also move the screens around it).
function scrollToLine(lineEl, smooth) {
  const panel = el.lyricsPanel;
  const top = lineEl.offsetTop - (panel.clientHeight - lineEl.offsetHeight) / 2;
  panel.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
}

function onTouchStart() {
  touching = true;
  clearTimeout(holdTimer);
}

function onTouchEnd() {
  if (!touching) return;
  touching = false;
  holdUntil = Date.now() + TOUCH_HOLD_MS;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => {
    const lineEl = lineEls[activeLyricsLineIndex];
    if (lineEl && followingNow()) scrollToLine(lineEl, true);
  }, TOUCH_HOLD_MS + 50);
}

// A new track started: forget the previous track's real tags and set up a fresh
// promise that provideRealTags() resolves — lets a lyrics fetch started before
// the real tag arrives wait for it once instead of firing twice (fetch now with
// weak data, fetch again once better data shows up).
export function startTrackTags() {
  currentRealTags = null;
  realTagsPromise = new Promise((resolve) => {
    resolveRealTagsPromise = resolve;
  });
  scheduleLyricsPrefetch();
}

// The real embedded tag read for the current track has arrived.
export function provideRealTags(tags) {
  currentRealTags = tags;
  if (resolveRealTagsPromise) {
    resolveRealTagsPromise(tags);
    resolveRealTagsPromise = null;
  }
}

// Leaves the lyrics view (closing the full player does this, so reopening it
// always starts back on the album art).
export function closeLyricsView() {
  if (!lyricsViewActive) return;
  lyricsViewActive = false;
  clearTimeout(nextLineTimer);
  el.fullPlayerArt.classList.remove("hidden");
  el.lyricsPanel.classList.add("hidden");
  el.lyricsBtn.classList.remove("icon-active");
  el.lyricsAutoscrollBtn.classList.add("hidden");
  el.lyricsWrongBtn.classList.add("hidden");
  setLyricsAutoScroll(true);
}

function setLyricsAutoScroll(on) {
  lyricsAutoScroll = on;
  el.lyricsAutoscrollBtn.classList.toggle("icon-active", on);
  el.lyricsAutoscrollBtn.title = on ? "Auto-scroll: on" : "Auto-scroll: off";
  const lineEl = lineEls[activeLyricsLineIndex];
  if (on && lineEl && followingNow()) scrollToLine(lineEl, true);
}

// Waits briefly for the real tag read to resolve (if one's in flight for the
// current track) rather than immediately settling for weaker metadata —
// bounded so a slow/failed tag read can't hang the lyrics fetch indefinitely.
function waitForRealTags(timeoutMs) {
  if (currentRealTags) return Promise.resolve(currentRealTags);
  if (!realTagsPromise) return Promise.resolve(null);
  return Promise.race([realTagsPromise, new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs))]);
}

function renderLyricsPanel(lyrics) {
  activeLyricsLineIndex = -1;
  lineEls = [];
  clearTimeout(nextLineTimer);
  el.lyricsPanel.innerHTML = "";
  el.lyricsPanel.scrollTop = 0;
  el.lyricsWrongBtn.classList.toggle("hidden", !lyrics.found);
  const songLength = audioEl.duration;
  const synced = lyrics.synced && lyrics.synced.length ? lyrics.synced : null;
  renderedWithoutLength = !(songLength > 0);
  showingSynced = !!synced && timedForThisRecording(lyrics.duration, songLength);
  const offTiming = !!synced && !showingSynced;
  if (lyrics.instrumental) {
    el.lyricsPanel.innerHTML = `<p class="status-msg lyrics-empty">This track is instrumental — no lyrics.</p>`;
    return;
  }
  if (showingSynced) {
    const lines = document.createDocumentFragment();
    lyrics.synced.forEach((line) => {
      const p = document.createElement("p");
      p.className = "lyrics-line";
      p.textContent = line.text || "♪";
      lineEls.push(p);
      lines.appendChild(p);
    });
    el.lyricsPanel.appendChild(lines);
    updateActiveLyricsLine(audioEl.currentTime);
    return;
  }
  const plain = lyrics.plain || (synced ? synced.map((line) => line.text).join("\n") : "");
  if (plain) {
    if (offTiming) {
      const note = document.createElement("p");
      note.className = "lyrics-note";
      note.textContent = "These lyrics were timed for a different recording of this song, so they're shown without the moving line.";
      el.lyricsPanel.appendChild(note);
    }
    const p = document.createElement("p");
    p.className = "lyrics-plain";
    p.textContent = plain;
    el.lyricsPanel.appendChild(p);
    return;
  }
  el.lyricsPanel.innerHTML = `<p class="status-msg lyrics-empty">No lyrics found for this song.</p>`;
}

// Where the data side looks for what it needs about a song.
function lyricsSources(track, { now = true } = {}) {
  return {
    // Only the song being played has its real tags and length known.
    getRealTags: () => (now && currentTrack() === track ? waitForRealTags(3000) : Promise.resolve(null)),
    getDuration: () => (now && currentTrack() === track ? Math.round(audioEl.duration) || 0 : 0),
    folderPath: () => folderPathOf(track.folderId),
    libraryArtist: () => libraryArtistFor(track.id),
  };
}

const LOADING_HTML = (text) => `<p class="status-msg lyrics-empty">${LOADER_HTML}${text}</p>`;

export async function showLyricsForCurrentTrack() {
  const track = currentTrack();
  if (!track) return;
  currentLyrics = null;
  lineEls = [];
  el.lyricsWrongBtn.classList.add("hidden");
  el.lyricsPanel.innerHTML = LOADING_HTML("Loading lyrics…");
  try {
    const lyrics = await getLyricsForTrack(track, lyricsSources(track));
    if (currentTrack() !== track || !lyricsViewActive) return; // track/view changed while fetching
    currentLyrics = lyrics;
    renderLyricsPanel(lyrics);
  } catch (err) {
    if (currentTrack() !== track || !lyricsViewActive) return;
    console.error("Lyrics lookup failed", err);
    el.lyricsPanel.innerHTML = `<p class="status-msg lyrics-empty">Couldn't load lyrics.</p>`;
  }
}

// Called with each position report (twice a second), and after a seek, pause
// or play: re-anchors the estimate and shows the right line. Cheap linear scan
// (a synced lyric file is at most a couple hundred lines), and only while the
// lyrics panel is open.
export function updateActiveLyricsLine(current) {
  // Shown before the song's length was known: now that it is, check the
  // lyrics were timed for this recording.
  if (renderedWithoutLength && audioEl.duration > 0 && currentLyrics) {
    renderedWithoutLength = false;
    if (showingSynced && !timedForThisRecording(currentLyrics.duration, audioEl.duration)) {
      renderLyricsPanel(currentLyrics);
      return;
    }
  }
  anchor = { pos: current, at: performance.now() };
  showLineAt(current);
}

// A jump in the song (the slider, or holding Next/Previous): moving the song
// is a clear sign you want to follow it again, so any touch pause ends, and
// the lyrics jump straight to the line instead of gliding there (a long glide
// kept getting restarted while the slider moved and could stop short).
function jumpToCurrentLine() {
  if (!lyricsViewActive) return;
  touching = false;
  holdUntil = 0;
  clearTimeout(holdTimer);
  anchor = { pos: audioEl.currentTime, at: performance.now() };
  showLineAt(audioEl.currentTime, true);
}

function showLineAt(pos, jump = false) {
  clearTimeout(nextLineTimer);
  if (!lyricsViewActive || !currentLyrics || !currentLyrics.synced || !currentLyrics.synced.length || !lineEls.length) return;
  const lines = currentLyrics.synced;
  const at = pos + LINE_LEAD_S;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= at) idx = i;
    else break;
  }
  // The next line switches on at its own moment, not at the next report.
  if (!audioEl.paused && idx + 1 < lines.length) {
    const wait = ((lines[idx + 1].time - at) / (audioEl.playbackRate || 1)) * 1000;
    nextLineTimer = setTimeout(() => showLineAt(estimatedPosition()), Math.max(0, wait) + 10);
  }
  if (idx === activeLyricsLineIndex) {
    if (jump && lineEls[idx] && followingNow()) scrollToLine(lineEls[idx], false);
    return;
  }
  const first = activeLyricsLineIndex === -1;
  if (lineEls[activeLyricsLineIndex]) lineEls[activeLyricsLineIndex].classList.remove("active");
  activeLyricsLineIndex = idx;
  const lineEl = lineEls[idx];
  if (!lineEl) return;
  lineEl.classList.add("active");
  // Opening the lyrics mid-song jumps straight to the line; after that it glides.
  if (followingNow()) scrollToLine(lineEl, !first && !jump);
}

// ---------- Wrong lyrics ----------
async function reportWrongLyrics() {
  const track = currentTrack();
  if (!track || !confirm("Are these the wrong lyrics for this song?\n\nThey'll be hidden for this song for good, and the app will look for others.")) return;
  el.lyricsWrongBtn.classList.add("hidden");
  el.lyricsPanel.innerHTML = LOADING_HTML("Looking for other lyrics…");
  currentLyrics = null;
  lineEls = [];
  try {
    const lyrics = await rejectLyrics(track, lyricsSources(track));
    if (currentTrack() !== track || !lyricsViewActive) return;
    currentLyrics = lyrics;
    renderLyricsPanel(lyrics);
    showToast(lyrics.found ? "Showing other lyrics" : "Hidden. No other lyrics found for this song.");
  } catch (err) {
    console.error("Couldn't look for other lyrics", err);
    if (currentTrack() === track && lyricsViewActive) el.lyricsPanel.innerHTML = `<p class="status-msg lyrics-empty">Couldn't load lyrics.</p>`;
  }
}

// ---------- Ready before you open them ----------
// Once lyrics have been used, the current song's and the next few songs' are
// looked up in the background a little after each song starts (mostly one small
// request each, and nothing for songs already kept), so they open instantly and
// also work in a dead zone.
const LYRICS_USED_KEY = "lyricsUsed";
const PREFETCH_AFTER_MS = 10000;
const PREFETCH_AHEAD = 6;
let prefetchTimer = null;
let prefetchRun = 0;

function scheduleLyricsPrefetch() {
  clearTimeout(prefetchTimer);
  const run = ++prefetchRun;
  prefetchTimer = setTimeout(async () => {
    if (!localStorage.getItem(LYRICS_USED_KEY) || navigator.onLine === false) return;
    const current = currentTrack();
    const songs = [current, ...getUpcomingTracks(PREFETCH_AHEAD)].filter(Boolean);
    for (const track of songs) {
      if (run !== prefetchRun) return; // the song changed: a new round has started
      try {
        await getLyricsForTrack(track, lyricsSources(track, { now: track === current }));
      } catch {
        // best effort: it's simply looked up when opened
      }
    }
  }, PREFETCH_AFTER_MS);
}

function toggleLyricsView() {
  // Closing goes through closeLyricsView() so the autoscroll reset (see its
  // own comment) also applies to tapping the lyrics button itself, not just
  // closing the whole player.
  if (lyricsViewActive) {
    closeLyricsView();
    return;
  }
  lyricsViewActive = true;
  try {
    localStorage.setItem(LYRICS_USED_KEY, "1");
  } catch {}
  el.fullPlayerArt.classList.add("hidden");
  el.lyricsPanel.classList.remove("hidden");
  el.lyricsBtn.classList.add("icon-active");
  el.lyricsAutoscrollBtn.classList.remove("hidden");
  showLyricsForCurrentTrack();
}

el.lyricsBtn.addEventListener("click", toggleLyricsView);
el.lyricsAutoscrollBtn.addEventListener("click", () => setLyricsAutoScroll(!lyricsAutoScroll));
el.lyricsWrongBtn.addEventListener("click", reportWrongLyrics);
el.lyricsPanel.addEventListener("touchstart", onTouchStart, { passive: true });
el.lyricsPanel.addEventListener("touchend", onTouchEnd, { passive: true });
el.lyricsPanel.addEventListener("touchcancel", onTouchEnd, { passive: true });
el.lyricsPanel.addEventListener("wheel", () => {
  onTouchStart();
  onTouchEnd();
}, { passive: true });
// A jump in the song, or pausing / resuming: the line is right again at once.
audioEl.addEventListener("seeked", jumpToCurrentLine);
for (const event of ["play", "pause"]) {
  audioEl.addEventListener(event, () => {
    if (lyricsViewActive) updateActiveLyricsLine(audioEl.currentTime);
  });
}
