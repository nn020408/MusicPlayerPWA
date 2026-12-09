// Saves the artists this phone has read to the list in OneDrive
// (nubeplayer-artists.json), so another phone gets them all in one download
// instead of reading every song again (syncArtistsFile in library.js). The PC
// tool (tools/scan-artists.js) writes the same file; with this it isn't needed.
//
// Only ever adds songs the list doesn't have. What's already in it stays.

import { fetchArtistsFile, saveArtistsFile } from "./graph.js";
import { getLibraryRootId, libraryFolderPaths, libraryTracks, normalizeText } from "./library.js";

const SHARED_KEY = "artistsShared"; // what sharedMark() was when the list last had everything
let sharing = false;

// Changes whenever more songs have been read (or another music folder is used),
// which is when the list is worth looking at again.
const sharedMark = () => `${getLibraryRootId()} ${libraryTracks.filter((t) => t.indexed).length}`;

// The list with this phone's songs added, or null when it already has them all.
function addMissingArtists(files) {
  const known = new Set(Object.keys(files).map(normalizeText));
  const all = { ...files };
  let added = 0;
  for (const t of libraryTracks) {
    const dir = libraryFolderPaths[t.folderId];
    if (!t.indexed || dir === undefined) continue;
    const path = dir ? `${dir}/${t.name}` : t.name;
    if (known.has(normalizeText(path))) continue;
    all[path] = (t.audio && t.audio.artist) || "";
    added++;
  }
  return added ? { added, files: Object.fromEntries(Object.keys(all).sort().map((k) => [k, all[k]])) } : null;
}

// Resolves to how many songs were added. Never throws: whatever goes wrong, the
// list is left as it was and it's tried again the next time artists are ready.
export async function shareArtists() {
  const rootId = getLibraryRootId();
  if (sharing || !libraryTracks.length || navigator.onLine === false || localStorage.getItem(SHARED_KEY) === sharedMark()) return 0;
  sharing = true;
  try {
    const current = await fetchArtistsFile(rootId);
    if (current && (current.version !== 2 || !current.files || typeof current.files !== "object")) throw new Error("unrecognised artists file");
    if (getLibraryRootId() !== rootId) return 0; // another music folder was chosen meanwhile
    const mark = sharedMark();
    const update = addMissingArtists(current ? current.files : {});
    if (update) await saveArtistsFile(rootId, { version: 2, createdAt: new Date().toISOString(), files: update.files });
    localStorage.setItem(SHARED_KEY, mark);
    return update ? update.added : 0;
  } catch (err) {
    console.warn("Couldn't save the artist list to OneDrive, trying again later", err);
    return 0;
  } finally {
    sharing = false;
  }
}
