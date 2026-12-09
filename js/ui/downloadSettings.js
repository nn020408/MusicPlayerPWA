// Settings > Downloads: smart downloads (the next songs, ahead of time) and
// "Download all covers". Android app only. Also hands the phone the list of
// songs to collect covers for, whenever the library is ready or has changed.

import { el } from "../core/dom.js";
import { getActiveAccount } from "../data/auth.js";
import { coverStatusText, getDownloadStatus, hasDownloads, saveDownloadSettings, shareSongsForCovers } from "../data/downloads.js";
import { libraryTracks } from "../data/library.js";
import { libraryEvents, libraryLoaded } from "./libraryWork.js";
import { showToast } from "./toast.js";

const REFRESH_MS = 3000;
const SHARE_DELAY_MS = 15000; // never competing with opening the app or the first song
const aheadButtons = [...el.smartAhead.querySelectorAll("button")];
let saves = 0; // an older answer must not undo what was just tapped

function showStatus(s) {
  el.smartSwitch.checked = s.smart;
  el.coversSwitch.checked = s.allCovers;
  el.smartAhead.classList.toggle("off", !s.smart);
  for (const b of aheadButtons) {
    const chosen = Number(b.dataset.ahead) === s.ahead;
    b.classList.toggle("chosen", chosen);
    b.setAttribute("aria-pressed", chosen);
    b.disabled = !s.smart;
  }
  el.coversStatus.textContent = coverStatusText(s);
}

// Repeats while the screen is open, so the cover count moves.
export async function openDownloadSettings() {
  const save = saves;
  try {
    const status = await getDownloadStatus();
    if (save === saves) showStatus(status);
  } catch (err) {
    console.warn("Couldn't read the download settings", err);
  }
  clearTimeout(openDownloadSettings.timer);
  openDownloadSettings.timer = setTimeout(() => {
    if (!el.settingsDownloadsOverlay.classList.contains("hidden")) openDownloadSettings();
  }, REFRESH_MS);
}

async function change(changes) {
  const save = ++saves;
  try {
    const status = await saveDownloadSettings(changes);
    if (save === saves) showStatus(status);
  } catch (err) {
    console.error("Couldn't save the download settings", err);
    showToast("Couldn't save that setting");
    openDownloadSettings();
  }
}

let shareTimer = null;
function shareSongsSoon() {
  clearTimeout(shareTimer);
  shareTimer = setTimeout(() => {
    if (libraryLoaded && libraryTracks.length && getActiveAccount()) shareSongsForCovers(libraryTracks);
  }, SHARE_DELAY_MS);
}

if (hasDownloads()) {
  el.settingsDownloadsBtn.classList.remove("hidden");
  el.smartSwitch.addEventListener("change", () => change({ smart: el.smartSwitch.checked }));
  el.coversSwitch.addEventListener("change", () => change({ allCovers: el.coversSwitch.checked }));
  for (const b of aheadButtons) b.addEventListener("click", () => change({ ahead: Number(b.dataset.ahead) }));
  for (const event of ["loaded", "scanned", "changed"]) libraryEvents.on(event, shareSongsSoon);
}
