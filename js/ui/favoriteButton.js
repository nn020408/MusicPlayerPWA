// The heart in the full player: one tap adds the current song to Favorites,
// another tap removes it. Favorites is still a normal playlist, so the "+"
// button keeps working for it too; this is just the one-tap shortcut.

import { el } from "../core/dom.js";
import { addTracksToPlaylist, FAVORITES_PLAYLIST_ID, loadPlaylists, removeTrackFromPlaylist } from "../data/playlists.js";
import { currentTrack } from "../player/player.js";
import { showToast } from "./toast.js";

function isFavorite(trackId) {
  const favorites = loadPlaylists().find((p) => p.id === FAVORITES_PLAYLIST_ID);
  return !!(favorites && favorites.tracks.some((t) => t.id === trackId));
}

// Called whenever the heart could be out of date: track change, opening the
// full player, and after the "+" dialog adds something.
export function refreshFavoriteButton() {
  const track = currentTrack();
  const on = !!track && isFavorite(track.id);
  el.favoriteBtn.classList.toggle("favorite-on", on);
  el.favoriteBtn.title = on ? "Remove from Favorites" : "Add to Favorites";
}

el.favoriteBtn.addEventListener("click", () => {
  const track = currentTrack();
  if (!track) return;
  if (isFavorite(track.id)) {
    removeTrackFromPlaylist(FAVORITES_PLAYLIST_ID, track.id);
    showToast("Removed from Favorites");
  } else {
    addTracksToPlaylist(FAVORITES_PLAYLIST_ID, [track]);
    showToast("Added to Favorites");
    el.favoriteBtn.classList.remove("heart-pop");
    void el.favoriteBtn.offsetWidth;
    el.favoriteBtn.classList.add("heart-pop");
  }
  refreshFavoriteButton();
});
