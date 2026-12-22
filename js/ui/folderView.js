// The main view: browsing folders, rooted at the chosen music folder.

import { escapeHtml } from "../core/text.js";
import { el } from "../core/dom.js";
import { listFolder, retryWithBackoff } from "../data/graph.js";
import { runWithConcurrency } from "../data/library.js";
import { setIndexPriorityFolder } from "../data/indexer.js";
import { playCurrent, setQueue } from "../player/player.js";
import { currentFolder, currentFolders, currentTracks, folderStack, pushFolder, replaceFolderStack, setListing, truncateFolderStack } from "../state/browse.js";
import { enterSelectMode, exitSelectMode, selectMode, setupLongPress, toggleItemSelection } from "./select.js";
import { FOLDER_ROW_SVG } from "./icons.js";
import { libraryEvents } from "./libraryWork.js";
import { trackRow } from "./trackRow.js";
import { openFolderActionsModal } from "./folderActions.js";
import { openTrackActionsModal } from "./trackActions.js";
import { LOADER_HTML } from "./loader.js";

function renderBreadcrumb() {
  el.breadcrumb.innerHTML = "";
  folderStack.forEach((folder, i) => {
    const btn = document.createElement("button");
    btn.className = "crumb";
    btn.textContent = folder.name;
    btn.addEventListener("click", () => {
      truncateFolderStack(i + 1);
      openFolder(folder.id, false);
    });
    el.breadcrumb.appendChild(btn);
    if (i < folderStack.length - 1) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "›";
      el.breadcrumb.appendChild(sep);
    }
  });
}

async function openFolder(folderId, pushToStack, folderName) {
  setIndexPriorityFolder(folderId); // the indexer reads what you are looking at first
  // Selection is scoped to whatever folder is currently shown (see
  // currentFolders/currentTracks below) — navigating away would leave it
  // pointing at rows that no longer exist, so just close it out first.
  if (selectMode) exitSelectMode();
  if (pushToStack) pushFolder({ id: folderId, name: folderName });
  renderBreadcrumb();
  el.statusMsg.innerHTML = `${LOADER_HTML}Loading…`;
  el.fileList.innerHTML = "";
  // Bad/spotty signal (as opposed to navigator.onLine going false) tends to
  // fail an individual request rather than reliably — retry a few times with
  // backoff instead of dead-ending on one attempt. isStillHere() guards
  // against applying a stale retry's result after the user has since
  // navigated to a different folder.
  const isStillHere = () => currentFolder()?.id === folderId;
  try {
    const { folders, tracks } = await retryWithBackoff(() => listFolder(folderId), {
      onRetry: (attempt) => {
        if (isStillHere()) el.statusMsg.innerHTML = `${LOADER_HTML}Connection trouble — retrying (${attempt})…`;
      },
    });
    if (!isStillHere()) return;
    setListing(tracks, folders);
    el.statusMsg.textContent = folders.length + tracks.length === 0 ? "This folder is empty." : "";

    folders.forEach((folder) => {
      const row = document.createElement("div");
      row.className = "row folder-row";
      row.innerHTML = `
        <span class="row-lead">
          <span class="row-icon folder-icon">${FOLDER_ROW_SVG}</span>
          <span class="select-check"><span class="circle">✓</span></span>
        </span>
        <span class="row-name">${escapeHtml(folder.name)}</span>
        <button class="row-menu-btn">⋮</button>
      `;

      const wasLongPress = setupLongPress(row, () => {
        if (!selectMode) enterSelectMode();
        toggleItemSelection("folder", folder.id, folder.name, folder, row);
      });

      row.addEventListener("click", (e) => {
        if (e.target.closest(".row-menu-btn")) return;
        if (wasLongPress()) return;
        if (selectMode) {
          toggleItemSelection("folder", folder.id, folder.name, folder, row);
          return;
        }
        openFolder(folder.id, true, folder.name);
      });
      row.querySelector(".row-menu-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        openFolderActionsModal(folder);
      });
      el.fileList.appendChild(row);
    });

    tracks.forEach((track, index) => {
      el.fileList.appendChild(
        trackRow(track, {
          selectable: true,
          onPlay: () => {
            setQueue(currentTracks, index);
            playCurrent();
          },
          onMenu: () => openTrackActionsModal(track, { onDeleted: () => removeTrackRowInstantly(track.id) }),
        })
      );
    });

    // Quietly warm each subfolder's own contents in the background (low
    // priority, bounded concurrency — same pattern as the library scan) so
    // that if you tap into one next, it's likely already cached instead of
    // needing its own fresh network round trip. One level deep only — this
    // is "prefetch what's visible right now", not a second library scan.
    // Fire-and-forget: never awaited, and listFolder's own folderListCache
    // already de-dupes this against anything the scan is doing in parallel.
    runWithConcurrency(5, folders.map((f) => f.id), (id) =>
      listFolder(id, { priority: "low" }).then(() => undefined).catch(() => undefined)
    );
  } catch (err) {
    console.error(err);
    if (isStillHere()) el.statusMsg.textContent = "Couldn't load this folder. Check your connection and try again.";
  }
}

export function openMainFolderView(stack) {
  replaceFolderStack(stack);
  openFolder(currentFolder().id, false);
}

// Re-reads the folder on screen (e.g. after the library was rescanned).
export function reloadCurrentFolder() {
  const folder = currentFolder();
  if (folder) openFolder(folder.id, false);
}

// OneDrive had changes while the app was open. If the folder on screen really
// looks different now, it's redrawn -- but only while sitting at the top of the
// list and not selecting, so nothing ever moves under your finger. Otherwise
// it's up to date the next time it's opened.
libraryEvents.on("changed", async (folderIds) => {
  const folder = currentFolder();
  if (!folder || !folderIds.has(folder.id)) return;
  const sameItems = (a, b) => a.length === b.length && a.every((x, i) => x.id === b[i].id && x.name === b[i].name);
  try {
    const { folders, tracks } = await listFolder(folder.id, { priority: "low" });
    if (currentFolder()?.id !== folder.id || selectMode || el.fileList.scrollTop > 0) return;
    if (!sameItems(folders, currentFolders) || !sameItems(tracks, currentTracks)) reloadCurrentFolder();
  } catch {
    // no signal: the folder stays as it is
  }
});

// Drops one song's row right away after it's deleted — no network round trip,
// so no spinner/blank-list flash. reloadCurrentFolder() was tried here first,
// but clears the whole list and waits on a fresh Graph listing, which for a
// single known removal is needless latency the user sees as the screen going
// blank until it comes back. currentTracks itself is left untouched: a stale
// entry in it only matters if "Shuffle"/"Play all" later queues this exact
// song, and playback already knows what to do with a song OneDrive no longer
// has (see the 404 handling in player.js) — it's skipped, not an error.
function removeTrackRowInstantly(trackId) {
  const row = Array.from(el.fileList.querySelectorAll(".track-row")).find((r) => r.dataset.trackId === trackId);
  if (row) row.remove();
  if (!el.fileList.querySelector(".row")) el.statusMsg.textContent = "This folder is empty.";
}

// "10 folders and 3 songs" under the last row. Counted from the rows actually
// on screen and refreshed by a MutationObserver, so it stays right however a
// row goes away (the ⋮ menu, the full player's trash icon, a reload) without
// each of those paths having to remember to update it. The observer only fires
// when rows are added/removed -- never while scrolling or playing -- and one
// folder render arrives as a single batch.
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function updateListCount() {
  const folders = el.fileList.querySelectorAll(":scope > .folder-row").length;
  const songs = el.fileList.querySelectorAll(":scope > .track-row").length;
  let label = el.fileList.querySelector(":scope > .list-count");
  if (!folders && !songs) {
    if (label) label.remove();
    return;
  }
  const text = [folders && plural(folders, "folder"), songs && plural(songs, "song")].filter(Boolean).join(" and ");
  if (!label) {
    label = document.createElement("p");
    label.className = "status-msg list-count";
  }
  if (label.textContent !== text) label.textContent = text;
  if (el.fileList.lastElementChild !== label) el.fileList.appendChild(label);
}

new MutationObserver(updateListCount).observe(el.fileList, { childList: true });

// Straight back to the top music folder, scrolled to the top (tapping Home
// while already on Home). The back button still steps up one folder at a time.
export function goToTopFolder() {
  if (folderStack.length > 1) {
    truncateFolderStack(1);
    openFolder(currentFolder().id, false);
  }
  el.fileList.scrollTo({ top: 0, behavior: "smooth" });
}

// One level up in the main view (the Android back button). False when already at the top.
export function goUpOneFolder() {
  if (folderStack.length <= 1) return false;
  truncateFolderStack(folderStack.length - 1);
  openFolder(currentFolder().id, false);
  return true;
}