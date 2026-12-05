// The bottom tab bar (Amazon Music's Home / Find / Library). Home is the
// folder view, unchanged; Find opens Search; Library opens the playlists
// screen. The tabs reuse the existing screens and their buttons, so nothing
// about how those screens work changes.
//
// Which tab is lit is worked out from what's actually open, not from the last
// tab tapped, so it stays right however a screen closes (Cancel, the Android
// back button, opening a song).

import { el } from "../core/dom.js";
import { goToTopFolder } from "./folderView.js";

function syncActiveTab() {
  const findOpen = !el.searchOverlay.classList.contains("hidden");
  const libraryOpen = !el.playlistsOverlay.classList.contains("hidden");
  el.tabFind.classList.toggle("active", findOpen);
  el.tabLibrary.classList.toggle("active", libraryOpen && !findOpen);
  el.tabHome.classList.toggle("active", !findOpen && !libraryOpen);
}

const hide = (overlay) => overlay.classList.add("hidden");

el.tabHome.addEventListener("click", () => {
  const alreadyHome = [el.searchOverlay, el.playlistsOverlay, el.detailOverlay].every((o) => o.classList.contains("hidden"));
  hide(el.searchOverlay);
  hide(el.playlistsOverlay);
  hide(el.detailOverlay);
  // A second tap on Home goes back to the top music folder (most music apps do this).
  if (alreadyHome) goToTopFolder();
});

el.tabFind.addEventListener("click", () => {
  hide(el.playlistsOverlay);
  hide(el.detailOverlay);
  if (el.searchOverlay.classList.contains("hidden")) el.searchBtn.click();
});

el.tabLibrary.addEventListener("click", () => {
  hide(el.searchOverlay);
  hide(el.detailOverlay);
  el.playlistsBtn.click(); // also redraws the list, so it's always current
});

const observer = new MutationObserver(syncActiveTab);
for (const overlay of [el.searchOverlay, el.playlistsOverlay]) observer.observe(overlay, { attributes: true, attributeFilter: ["class"] });
syncActiveTab();
