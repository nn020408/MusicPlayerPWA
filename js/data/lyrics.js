// Finding lyrics online: LRCLIB (synced and plain) first, then lyrics.ovh as a
// plain-text fallback. Candidates are scored against the song's title, artist
// and length so a low-confidence guess is never shown as a match. No screen code
// here; the panel lives in ui/lyrics.js.

import { readSavedLyrics, saveLyrics } from "./lyricsStore.js";
import { cleanTrackTitle, creditedNames, fieldMatchScore } from "./textMatch.js";

function parseSyncedLyrics(lrc) {
  const lines = [];
  const timeTag = /\[(\d{2}):(\d{2}(?:\.\d{1,3})?)\]/g;
  // Some LRC files carry an [offset:+/-ms] metadata tag to correct for the
  // specific rip/encode they were timed against — silently ignoring this
  // was a real source of "lyrics don't quite match the position" reports,
  // not just crowd-sourced timestamp inaccuracy. Per the (informal) LRC
  // convention, a positive offset means the tag times run late, so it's
  // subtracted to land on the actual audio position.
  const offsetMatch = lrc.match(/\[offset:\s*([+-]?\d+)\]/i);
  const offsetSeconds = offsetMatch ? parseInt(offsetMatch[1], 10) / 1000 : 0;
  lrc.split("\n").forEach((line) => {
    const matches = [...line.matchAll(timeTag)];
    if (!matches.length) return;
    const text = line.replace(timeTag, "").trim();
    matches.forEach((m) => {
      lines.push({ time: parseInt(m[1], 10) * 60 + parseFloat(m[2]) - offsetSeconds, text });
    });
  });
  return lines.sort((a, b) => a.time - b.time);
}

// Used only against /api/search results, which can return several loosely-
// matched candidates (covers, live versions, other songs with a similar
// title) — blindly trusting index 0 was a real source of wrong lyrics.
// Scores each candidate against what we actually asked for and only accepts
// the best one if it clears a minimum bar, rather than always showing
// *something*.
// A different edit/recording of the same title+artist (a different intro
// length, a remix, a radio edit vs. the album version) is exactly what
// produces the "lyrics slowly drift out of sync over the song" reports —
// each line's relative timing is internally correct, but the whole file is
// offset by however much longer/shorter that recording's intro is. Unlike a
// wrong-song match, title+artist both still look right, so duration is the
// only signal that can catch this at all. Hard-rejecting a large mismatch
// (rather than just under-scoring it) matters because title+artist alone can
// otherwise still clear LYRICS_MATCH_THRESHOLD even with a badly wrong
// duration — see isDurationMismatch below, used both here and as a direct
// sanity check on the non-scored lookup strategies.
function isDurationMismatch(durationA, durationB) {
  return durationA && durationB && Math.abs(durationA - durationB) > 20;
}

function scoreLyricsCandidate(candidate, wantTitle, wantArtist, wantDuration) {
  if (isDurationMismatch(wantDuration, candidate.duration)) return -Infinity;
  let score = 0;
  score += fieldMatchScore(wantTitle, candidate.trackName, 3, 1.5);
  score += fieldMatchScore(wantArtist, candidate.artistName, 3, 1.5);

  if (wantDuration && candidate.duration) {
    const diff = Math.abs(candidate.duration - wantDuration);
    if (diff <= 6) score += 2; // a few seconds off — same tolerance intent as strategy 2's own comment
    else if (diff <= 12) score -= 1;
    else score -= 3; // 12-20s: likely a different edit, but not quite the hard cutoff above
  }
  return score;
}

// A lone exact title match (worth 3) used to clear this on its own — the
// bug that showed unrelated Spanish rap lyrics for a vallenato track called
// "Casualidad" ("coincidence"): common enough as a title that it collides
// across genres, and with no artist tag on the file to corroborate against,
// title-only was the *only* signal available. Raised so an exact title match
// needs at least a partial second signal (artist or duration) to pass —
// title alone, or artist alone, is no longer enough by itself.
const LYRICS_MATCH_THRESHOLD = 4;

function bestScoredMatch(results, wantTitle, wantArtist, wantDuration) {
  let best = null;
  let bestScore = -Infinity;
  for (const candidate of results) {
    const score = scoreLyricsCandidate(candidate, wantTitle, wantArtist, wantDuration);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return bestScore >= LYRICS_MATCH_THRESHOLD ? best : null;
}

// One request. { data } when it was answered (data null: not found there),
// { failed: true } when it couldn't be (no signal, the service having trouble):
// only an answered "not found" may be remembered as one.
async function ask(url) {
  try {
    const res = await fetch(url);
    if (res.status === 429 || res.status >= 500) return { failed: true };
    return { data: res.ok ? await res.json() : null };
  } catch {
    return { failed: true };
  }
}

// What the song is, for looking it up: from the real tags when known, else the
// file name, the library and the folder.
function lyricsQuery(track, realTags, sources) {
  const rawTitle = (realTags && realTags.title) || track.name.replace(/\.[^/.]+$/, "");
  const cleanTitle = cleanTrackTitle(rawTitle);
  // The playing copy of a track can be from before its artist tag was read, so
  // the library's own copy (looked up by id) is the last source before the folder.
  const rawArtist = (realTags && realTags.artist) || (track.audio && track.audio.artist) || (sources.libraryArtist && sources.libraryArtist()) || "";
  // Files with no artist tag often sit in an artist's own folder ("Diomedes Diaz/
  // 02 - No Comprendo.mp3"), so the folder name stands in as the artist — the
  // only one tried when there's no tag, so it never overrides a real tag.
  const folderName = ((sources.folderPath && sources.folderPath()) || "").split("/").pop();
  // A collab tag like "Diomedes Diaz/Ivan Zuleta" is tried as each artist in turn
  // (LRCLIB files most songs under one of them), then as the whole credit.
  const artistSources = rawArtist ? [...creditedNames(rawArtist), rawArtist] : [folderName];
  const artists = [...new Set(artistSources.filter(Boolean))].slice(0, 3);
  return {
    cleanTitle,
    titles: [...new Set([cleanTitle, rawTitle])],
    artists,
    artist: artists[0] || "",
    album: (realTags && realTags.album) || (track.audio && track.audio.album) || "",
    duration: sources.getDuration() || 0,
  };
}

const getParams = (q, artist, withDuration) => {
  const params = new URLSearchParams({ track_name: q.cleanTitle, artist_name: artist });
  if (q.album) params.set("album_name", q.album);
  if (withDuration) params.set("duration", String(q.duration));
  return params;
};

// Looks the song up, skipping lyrics the user rejected for it. Resolves to
// { hit, complete }: hit is the best lyrics found ({ id, plain, synced,
// instrumental, duration }) or null; complete is false when some request
// couldn't be answered, so a "nothing found" isn't to be trusted.
async function lookUpLyrics(q, rejected) {
  let complete = true;
  const usable = (r) => r && !rejected.has(String(r.id));
  const answered = (reply) => {
    if (reply.failed) complete = false;
    return reply.data || null;
  };
  const exact = (r) => (usable(r) && !isDurationMismatch(q.duration, r.duration) ? r : null);
  const scored = (list, artist) => bestScoredMatch((Array.isArray(list) ? list : []).filter(usable), q.cleanTitle, artist, q.duration);

  // 1) Exact match on the cleaned title with the first artist: nearly always the
  // one that works, so it's asked alone first (a single request). Still checked
  // against our own duration: LRCLIB's own duration param may be tolerant
  // server-side in ways we can't see.
  const first = q.artist ? exact(answered(await ask(`https://lrclib.net/api/get?${getParams(q, q.artist, !!q.duration)}`))) : null;
  if (first) return { hit: first, complete };

  // Otherwise every other way of asking at once, then the best by priority:
  //  1) exact, the other artists      2) exact without duration (a radio edit vs.
  //  the album version being a few seconds off; still checked against ours)
  //  3) search, each title and artist, scored    3b) free text, title and artist
  //  4) title only (a missing or wrong artist tag), scored
  //  5) lyrics.ovh, plain text only, when LRCLIB has nothing at all
  const tries = [];
  for (const a of q.artists.slice(1)) tries.push(ask(`https://lrclib.net/api/get?${getParams(q, a, !!q.duration)}`).then((r) => exact(answered(r))));
  if (q.duration) for (const a of q.artists) tries.push(ask(`https://lrclib.net/api/get?${getParams(q, a, false)}`).then((r) => exact(answered(r))));
  for (const title of q.titles) {
    for (const a of q.artists) tries.push(ask(`https://lrclib.net/api/search?${new URLSearchParams({ track_name: title, artist_name: a })}`).then((r) => scored(answered(r), a)));
  }
  tries.push(ask(`https://lrclib.net/api/search?${new URLSearchParams({ q: [q.cleanTitle, q.artist].filter(Boolean).join(" ") })}`).then((r) => scored(answered(r), q.artist)));
  tries.push(ask(`https://lrclib.net/api/search?${new URLSearchParams({ track_name: q.cleanTitle })}`).then((r) => scored(answered(r), "")));
  const ovh = q.artist && q.cleanTitle && !rejected.has("ovh") ? ask(`https://api.lyrics.ovh/v1/${encodeURIComponent(q.artist)}/${encodeURIComponent(q.cleanTitle)}`) : null;
  const found = await Promise.all(tries);
  const hit = found.find(Boolean);
  if (hit) return { hit, complete };
  const plain = ovh ? answered(await ovh) : null;
  if (plain && plain.lyrics) return { hit: { id: "ovh", plainLyrics: plain.lyrics }, complete };
  return { hit: null, complete };
}

// The parts of an answer worth keeping.
const keptHit = (r) => (r ? { id: String(r.id), plain: r.plainLyrics || null, synced: r.syncedLyrics || null, instrumental: !!r.instrumental, duration: r.duration || 0 } : null);

const lyricsResult = (hit) => ({
  plain: hit ? hit.plain : null,
  synced: hit && hit.synced ? parseSyncedLyrics(hit.synced) : null,
  instrumental: !!(hit && hit.instrumental),
  found: !!hit,
  duration: hit ? hit.duration : 0,
});

// The moving line is only shown when the lyrics were timed for a recording
// within 10 seconds of the song's own length (a longer ending or a bit of
// silence doesn't move the lines): a longer gap means a different
// version (sped up, cut intro...) and the lit line would drift off the singing.
// Those are shown as plain text.
const SYNC_TOLERANCE_S = 10;
export function timedForThisRecording(lyricsDuration, songDuration) {
  if (!lyricsDuration || !songDuration || !isFinite(songDuration)) return true; // can't tell: trust them
  return Math.abs(lyricsDuration - songDuration) <= SYNC_TOLERANCE_S;
}

const NOTHING_FOUND_DAYS = 7; // a song with no lyrics is asked about again after this

// sources: { getRealTags(), getDuration(), folderPath(), libraryArtist() } — the
// real embedded tag (a promise, possibly waiting for the tag read to finish),
// the song's length in seconds, its folder and its artist from the library.
// The real tag beats item.audio (OneDrive's lighter folder-listing metadata).
// options.reject: the lyrics now shown are wrong for this song: never show them
// again for it, and look for others.
async function findLyrics(track, sources, { reject = false } = {}) {
  const saved = (await readSavedLyrics(track.id)) || { rejected: [] };
  const rejected = new Set(saved.rejected || []);
  if (reject && saved.hit) rejected.add(saved.hit.id);
  const duration = sources.getDuration() || 0;
  if (!reject) {
    // Saved earlier, for the same recording: lyrics found for a different edit
    // (a much longer intro) would run out of time all through the song.
    if (saved.hit && !isDurationMismatch(duration, saved.hit.duration)) return lyricsResult(saved.hit);
    if (saved.savedAt && !saved.hit && saved.full && Date.now() - saved.savedAt < NOTHING_FOUND_DAYS * 86400000) return lyricsResult(null);
  }
  const realTags = await sources.getRealTags();
  const { hit, complete } = await lookUpLyrics(lyricsQuery(track, realTags, sources), rejected);
  const kept = keptHit(hit);
  if (kept || complete) {
    // full: a "nothing found" from a lookup that had the real tags and length.
    saveLyrics(track.id, { savedAt: Date.now(), full: !!(realTags && duration), hit: kept, rejected: [...rejected] });
  }
  return lyricsResult(kept);
}

// Asking again for the same song (reopening the panel, or after looking it up
// ahead of time) shares one lookup.
const lyricsCache = new Map(); // itemId -> Promise<result>

export function getLyricsForTrack(track, sources) {
  if (lyricsCache.has(track.id)) {
    // Looked up ahead of time, before the song's length was known: still
    // checked against it now, and looked up again if it's another recording.
    return lyricsCache.get(track.id).then((r) => {
      if (!r.found || !isDurationMismatch(sources.getDuration(), r.duration)) return r;
      lyricsCache.delete(track.id);
      return getLyricsForTrack(track, sources);
    });
  }
  const promise = findLyrics(track, sources);
  lyricsCache.set(track.id, promise);
  // A miss isn't kept here: it may have come from a lookup made before the
  // artist tag finished loading, or with no signal, so reopening tries again
  // (a real "nothing found" is remembered by findLyrics itself).
  promise.then((r) => {
    if (!r.found) lyricsCache.delete(track.id);
  });
  return promise;
}

// The lyrics shown are wrong for this song: hides them for good and resolves to
// whatever else is found.
export function rejectLyrics(track, sources) {
  const promise = findLyrics(track, sources, { reject: true });
  lyricsCache.set(track.id, promise);
  promise.then((r) => {
    if (!r.found) lyricsCache.delete(track.id);
  });
  return promise;
}
