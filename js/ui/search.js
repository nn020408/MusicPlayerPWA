// Search: songs and artists in one box, grouped like Spotify, plus the Artists
// view.

import { escapeHtml } from "../core/text.js";
import { el } from "../core/dom.js";
import { getArtists, searchArtists, searchLibrary, songsByArtistKey } from "../data/library.js";
import { indexCounts } from "../data/indexer.js";
import { playCurrent, setQueue } from "../player/player.js";
import { ensureLibraryLoaded, indexState, isIndexPaused, libraryEvents, libraryLoaded } from "./libraryWork.js";
import { MIC_ROW_SVG } from "./icons.js";
import { trackRow } from "./trackRow.js";
import { openDetailList } from "./detailOverlay.js";
import { openTrackActionsModal } from "./trackActions.js";

// One box matches song name and artist (accent-insensitive, any word order).
// Results come in sections: matching artists first, then songs. With nothing
// typed, the Artists view is one tap away, with a short note while artist names
// are still being read in the background.
const SEARCH_SONG_LIMIT = 200;

let searchView = "home"; // home | artists | results — what is on screen now

el.searchBtn.addEventListener("click", async () => {
  el.searchOverlay.classList.remove("hidden");
  el.searchInput.value = "";
  el.searchResults.innerHTML = "";
  el.searchInput.focus();
  if (!libraryLoaded) {
    // rescanLibrary()'s onProgress (via setScanProgressUI) takes over showing
    // live progress here now, same text as Settings, since the overlay is open.
    await ensureLibraryLoaded();
  }
  if (libraryLoaded && !el.searchInput.value.trim()) renderSearchHome();
});

el.searchCloseBtn.addEventListener("click", () => el.searchOverlay.classList.add("hidden"));

let searchDebounceTimer = null;

el.searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(runSearch, 150);
});

// Shown above search home / the Artists view / results while artists are still
// being read. No counts and nothing to press: it happens by itself (the details
// are in Settings > Library). Empty string (and the element hides itself via
// :empty) when there's nothing to say.
function indexBannerHtml() {
  const { done, total } = indexCounts();
  if (!total || done >= total || indexState === "done") return "";
  if (isIndexPaused()) return "Some artists are missing because reading them is paused. You can resume it in Settings > Library.";
  return "Artists are still filling in by themselves, so some may be missing for now.";
}

function updateIndexBanner() {
  const banner = document.getElementById("index-banner");
  if (banner) banner.innerHTML = indexBannerHtml();
}

// The artist list grows by itself while artists are being read: at most every
// few seconds, and only while it's scrolled to the top, so rows never jump
// around while you're looking for someone further down.
const ARTISTS_REDRAW_MS = 4000;
let artistsDrawnAt = 0;
let artistsDrawnCount = 0;

function refreshArtistsOnScreen(finished) {
  if (el.searchOverlay.classList.contains("hidden") || el.searchInput.value.trim() || searchView === "results") return;
  if (el.searchResults.scrollTop > 0) return;
  if (!finished && Date.now() - artistsDrawnAt < ARTISTS_REDRAW_MS) return;
  if (getArtists().length === artistsDrawnCount) return;
  if (searchView === "artists") renderArtistsView();
  else renderSearchHome();
}

libraryEvents.on("indexProgress", () => {
  updateIndexBanner();
  refreshArtistsOnScreen(indexState === "done");
});

// Scrolled back up: show what came in meanwhile.
el.searchResults.addEventListener("scroll", () => refreshArtistsOnScreen(true), { passive: true });

libraryEvents.on("scanned", () => {
  if (!el.searchOverlay.classList.contains("hidden") && !el.searchInput.value.trim()) renderSearchHome();
});

libraryEvents.on("scanFailed", () => {
  if (!el.searchOverlay.classList.contains("hidden") && !el.searchInput.value.trim()) {
    el.searchResults.innerHTML = `<p class="status-msg">Couldn't finish scanning your library.</p>`;
  }
});

libraryEvents.on("reset", () => {
  if (!el.searchOverlay.classList.contains("hidden")) el.searchResults.innerHTML = "";
});

function artistRowHtml(a) {
  return `<div class="row" data-artist-key="${encodeURIComponent(a.key)}">
    <span class="row-icon note-icon">${MIC_ROW_SVG}</span>
    <div class="row-text"><div class="row-name">${escapeHtml(a.name)}</div><div class="row-sub">${a.count} song${a.count === 1 ? "" : "s"}</div></div>
  </div>`;
}

function renderSearchHome() {
  searchView = "home";
  const n = getArtists().length;
  artistsDrawnAt = Date.now();
  artistsDrawnCount = n;
  const sub = n ? `${n.toLocaleString()} artist${n === 1 ? "" : "s"}` : "Filling in as songs are read";
  el.searchResults.innerHTML = `<div id="index-banner" class="index-banner">${indexBannerHtml()}</div>
    <div class="row" data-act="artists">
      <span class="row-icon note-icon">${MIC_ROW_SVG}</span>
      <div class="row-text"><div class="row-name">Artists</div><div class="row-sub">${sub}</div></div>
    </div>`;
}

// Android back while Search is open: the Artists view is one level inside
// Search, so step back out of it first.
export function handleSearchBack() {
  if (searchView === "artists") {
    renderSearchHome();
    return true;
  }
  el.searchOverlay.classList.add("hidden");
  return true;
}

function renderArtistsView() {
  searchView = "artists";
  const artists = getArtists();
  artistsDrawnAt = Date.now();
  artistsDrawnCount = artists.length;
  el.searchResults.innerHTML = `<div class="toolbar"><button class="text-btn" data-act="back">‹ Back</button></div>
    <div id="index-banner" class="index-banner">${indexBannerHtml()}</div>
    ${artists.length ? artists.map(artistRowHtml).join("") : `<p class="status-msg">No artists yet. They appear as songs are read.</p>`}`;
  el.searchResults.scrollTop = 0;
}

function openArtist(key) {
  const artist = getArtists().find((a) => a.key === key);
  openDetailList(artist ? artist.name : key, songsByArtistKey(key));
}

// One listener for everything in the results pane that isn't a song row
// (song rows carry their own handlers from trackRow()).
el.searchResults.addEventListener("click", (e) => {
  const target = e.target.closest("[data-act], [data-artist-key]");
  if (!target) return;
  if (target.dataset.artistKey) {
    openArtist(decodeURIComponent(target.dataset.artistKey));
    return;
  }
  const act = target.dataset.act;
  if (act === "artists") renderArtistsView();
  else if (act === "back") renderSearchHome();
});

function runSearch() {
  const query = el.searchInput.value;
  if (!query.trim()) {
    if (libraryLoaded) renderSearchHome();
    else el.searchResults.innerHTML = "";
    return;
  }
  searchView = "results";
  const artists = searchArtists(query).slice(0, 5);
  const songs = searchLibrary(query);
  el.searchResults.innerHTML = `<div id="index-banner" class="index-banner">${indexBannerHtml()}</div>`;
  if (!artists.length && !songs.length) {
    el.searchResults.insertAdjacentHTML("beforeend", `<p class="status-msg">No matches.</p>`);
    return;
  }
  if (artists.length) {
    el.searchResults.insertAdjacentHTML("beforeend", `<div class="section-title">Artists</div>${artists.map(artistRowHtml).join("")}`);
  }
  if (songs.length) {
    el.searchResults.insertAdjacentHTML("beforeend", `<div class="section-title">Songs (${songs.length.toLocaleString()})</div>`);
    songs.slice(0, SEARCH_SONG_LIMIT).forEach((track, index) => {
      el.searchResults.appendChild(
        trackRow(track, {
          onPlay: () => {
            setQueue(songs, index);
            playCurrent();
          },
          onMenu: () => openTrackActionsModal(track, { onDeleted: runSearch }),
        })
      );
    });
    if (songs.length > SEARCH_SONG_LIMIT) {
      el.searchResults.insertAdjacentHTML("beforeend", `<p class="status-msg">Showing the first ${SEARCH_SONG_LIMIT} songs. Type more to narrow it down.</p>`);
    }
  }
}