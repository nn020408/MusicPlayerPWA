// The "Add to playlist" screen (Amazon Music's style): "Create playlist" at
// the top, then every playlist with its cover and a + button.

import { el } from "../core/dom.js";
import { escapeHtml } from "../core/text.js";
import { addTracksToPlaylist, FAVORITES_PLAYLIST_ID, loadPlaylists } from "../data/playlists.js";
import { getThumbnailUrl } from "../data/graph.js";
import { openCreatePlaylist } from "./createPlaylist.js";
import { refreshFavoriteButton } from "./favoriteButton.js";
import { FALLBACK_GRADIENT } from "./fallbackArt.js";
import { showToast } from "./toast.js";

let pendingTracksForPlaylist = [];

// A playlist's cover: a heart for Favorites, otherwise the covers of its
// first four songs as a 2x2 grid (just one when it has fewer than four).
// Starts as a colored placeholder; each picture is swapped in only once it
// has downloaded, and pictures already seen this session come from cache.
export function playlistCover(pl) {
  const cover = document.createElement("span");
  cover.className = "pl-cover";
  if (pl.id === FAVORITES_PLAYLIST_ID) {
    cover.classList.add("pl-cover-likes");
    cover.textContent = "♥";
    return cover;
  }
  cover.style.background = FALLBACK_GRADIENT;
  const ids = pl.tracks.slice(0, 4).map((t) => t.id);
  const useGrid = ids.length === 4;
  (useGrid ? ids : ids.slice(0, 1)).forEach((id) => {
    getThumbnailUrl(id).then((url) => {
      if (!url) return;
      const img = new Image();
      img.onload = () => {
        if (!cover.isConnected) return;
        if (useGrid) cover.classList.add("pl-cover-grid");
        cover.appendChild(img);
      };
      img.src = url;
    });
  });
  return cover;
}

function addTo(pl) {
  const added = addTracksToPlaylist(pl.id, pendingTracksForPlaylist);
  el.addPlaylistModal.classList.add("hidden");
  showToast(added === 1 ? `Added to "${pl.name}"` : `Added ${added} songs to "${pl.name}"`);
  if (pl.id === FAVORITES_PLAYLIST_ID) refreshFavoriteButton(); // keeps the full player's heart in step
}

// Accepts a single track or an array (e.g. every song found under a folder).
export function openAddToPlaylistModal(trackOrTracks) {
  pendingTracksForPlaylist = Array.isArray(trackOrTracks) ? trackOrTracks : [trackOrTracks];
  el.addPlaylistList.innerHTML = "";
  loadPlaylists().forEach((pl) => {
    const row = document.createElement("div");
    row.className = "pl-row";
    row.appendChild(playlistCover(pl));
    row.insertAdjacentHTML("beforeend", `<span class="pl-name">${escapeHtml(pl.name)}</span><span class="pl-add" aria-hidden="true">+</span>`);
    row.addEventListener("click", () => addTo(pl));
    el.addPlaylistList.appendChild(row);
  });
  el.addPlaylistModal.classList.remove("hidden");
}

el.addPlaylistNewBtn.addEventListener("click", () => {
  openCreatePlaylist((pl) => addTo(pl));
});

el.addPlaylistCancelBtn.addEventListener("click", () => el.addPlaylistModal.classList.add("hidden"));
