// "Create a new playlist" screen (Amazon Music's style), replacing the
// browser's plain name prompt. Used from the Add to playlist screen and from
// Playlists' "+ New Playlist".

import { el } from "../core/dom.js";
import { createPlaylist } from "../data/playlists.js";

let onCreated = null;

// onCreatedCallback(playlist) runs after Save.
export function openCreatePlaylist(onCreatedCallback) {
  onCreated = onCreatedCallback;
  el.createPlaylistInput.value = "";
  el.createPlaylistSaveBtn.disabled = true;
  el.createPlaylistOverlay.classList.remove("hidden");
  setTimeout(() => el.createPlaylistInput.focus(), 50); // after it's visible, so the keyboard opens
}

export function closeCreatePlaylist() {
  onCreated = null;
  el.createPlaylistInput.blur();
  el.createPlaylistOverlay.classList.add("hidden");
}

function save() {
  const name = el.createPlaylistInput.value.trim();
  if (!name) return;
  const callback = onCreated;
  const playlist = createPlaylist(name);
  closeCreatePlaylist();
  callback && callback(playlist);
}

el.createPlaylistInput.addEventListener("input", () => {
  el.createPlaylistSaveBtn.disabled = !el.createPlaylistInput.value.trim();
});
el.createPlaylistInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") save();
});
el.createPlaylistSaveBtn.addEventListener("click", save);
el.createPlaylistCloseBtn.addEventListener("click", closeCreatePlaylist);
