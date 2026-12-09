// Keeps the library up to date by itself. OneDrive can answer "what changed
// since last time?" in one quick request, so new, renamed, moved and deleted
// songs are picked up without re-reading every folder.
//
// The first time (or when OneDrive no longer remembers our last visit) it sends
// the full list instead, which takes under a minute in the background. Either
// way nothing in the live library is touched until everything has arrived, and
// artists already read are kept.

import { fetchChanges, fetchItemId, forgetFolderListings, listFolder, retryWithBackoff } from "./graph.js";
import { getLibraryRootId, isScanning, libraryFolderPaths, librarySyncLink, libraryTracks, makeTrack, renameTrack, replaceLibrary, runWithConcurrency, setLibrarySyncLink } from "./library.js";

// Losing this much at once is suspicious (a bad answer, not a clean-up), so it
// is never applied directly: the caller does a normal folder scan instead.
const SYNC_MAX_LOSS_SHARE = 0.2;
const SYNC_MAX_LOSS_SONGS = 20;

// The folders as a tree (id -> { name, parent }), from the saved id -> path map.
function folderTree(paths, rootId) {
  const idByPath = new Map(Object.entries(paths).map(([id, path]) => [path, id]));
  const tree = new Map();
  for (const [id, path] of Object.entries(paths)) {
    if (id === rootId) continue;
    const cut = path.lastIndexOf("/");
    tree.set(id, { name: path.slice(cut + 1), parent: idByPath.get(cut < 0 ? "" : path.slice(0, cut)) });
  }
  return tree;
}

// Back to id -> path, keeping only folders that really lead up to the music
// folder. Whatever sits in a deleted or moved-away folder drops out on its own.
function pathsFromTree(tree, rootId) {
  const paths = { [rootId]: "" };
  const resolve = (id, depth) => {
    if (id in paths) return paths[id];
    const node = tree.get(id);
    if (!node || depth > 100) return undefined;
    const parentPath = resolve(node.parent, depth + 1);
    if (parentPath === undefined) return undefined;
    return (paths[id] = parentPath ? `${parentPath}/${node.name}` : node.name);
  };
  for (const id of tree.keys()) resolve(id, 0);
  return paths;
}

// A folder that just appeared may have been moved in with everything already
// inside it, and OneDrive then reports only the folder. So its contents are listed.
async function listNewFolders(tree, songs, known, rootId) {
  const paths = pathsFromTree(tree, rootId);
  const fresh = [...tree.keys()].filter((id) => !known.has(id) && id in paths);
  const seen = new Set(fresh);
  forgetFolderListings(fresh);
  await runWithConcurrency(3, fresh, async (id) => {
    const listing = await retryWithBackoff(() => listFolder(id, { priority: "low" }), { maxAttempts: 3 });
    for (const t of listing.tracks) songs.set(t.id, { id: t.id, name: t.name, parent: id, audio: t.audio });
    const more = [];
    for (const f of listing.folders) {
      tree.set(f.id, { name: f.name, parent: id });
      if (known.has(f.id) || seen.has(f.id)) continue;
      seen.add(f.id);
      more.push(f.id);
    }
    return more;
  });
}

// Folders whose contents look different now, so their remembered listings can go.
function changedFolders(before, after, tree, oldTree) {
  const ids = new Set();
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[id] === after[id]) continue;
    for (const node of [tree.get(id), oldTree.get(id)]) if (node && node.parent) ids.add(node.parent);
  }
  return ids;
}

// Resolves to { status, added, removed, folderIds, touched }. touched: known songs
// OneDrive reported as edited (their cover may be new). status:
//   "same"      nothing changed            "changed"   the library was updated
//   "needsScan" the answer looked wrong, nothing was applied
//   "skipped"   the library was replaced meanwhile (rescan, sign-out), nothing applied
// Throws on network trouble, also without having touched anything.
// isCurrent() tells whether the caller still wants the result.
export async function syncLibraryChanges(isCurrent) {
  const rootId = getLibraryRootId();
  const startedFrom = librarySyncLink;
  let link = startedFrom && startedFrom.rootId === rootId ? startedFrom.url : null;
  let answer;
  try {
    answer = await fetchChanges(rootId, link);
  } catch (err) {
    if (!link || ![400, 404, 410].includes(err.status)) throw err;
    link = null; // OneDrive forgot our last visit: ask for everything
    answer = await fetchChanges(rootId, null);
  }
  const full = !link;
  const outdated = () => !isCurrent() || isScanning || librarySyncLink !== startedFrom || getLibraryRootId() !== rootId;
  const nextLink = { rootId, url: answer.link };
  const same = { status: "same", added: 0, removed: 0, folderIds: new Set(), touched: [] };
  if (!answer.items.length && !full) {
    if (outdated()) return { ...same, status: "skipped" };
    setLibrarySyncLink(nextLink);
    return same;
  }

  // The music folder can be stored as plain "root" while OneDrive reports its real id.
  const realRootId = await fetchItemId(rootId);
  const local = (id) => (id === realRootId ? rootId : id);
  const tree = full ? new Map() : folderTree(libraryFolderPaths, rootId);
  const known = new Set([rootId, ...tree.keys()]);
  const songs = new Map(); // id -> the song as it is now, or null when it's gone
  for (const item of answer.items) {
    const id = local(item.id);
    if (id === rootId) continue;
    if (item.deleted) {
      tree.delete(id);
      songs.set(id, null);
    } else if (item.isFolder) tree.set(id, { name: item.name, parent: local(item.parent) });
    else songs.set(id, item.isAudio ? { id, name: item.name, parent: local(item.parent), audio: item.audio } : null);
  }
  if (!full) await listNewFolders(tree, songs, known, rootId);
  if (outdated()) return { ...same, status: "skipped" };

  // From here on nothing waits, so the library can't change underneath.
  const before = libraryFolderPaths;
  const paths = pathsFromTree(tree, rootId);
  const folderIds = changedFolders(before, paths, tree, folderTree(before, rootId));
  const kept = [];
  const updates = [];
  const have = new Set();
  for (const t of libraryTracks) {
    have.add(t.id);
    const now = songs.has(t.id) ? songs.get(t.id) : full ? null : { name: t.name, parent: t.folderId };
    if (!now || !(now.parent in paths)) {
      folderIds.add(t.folderId);
      continue;
    }
    kept.push(t);
    if (now.name !== t.name || now.parent !== t.folderId) updates.push([t, now]);
  }
  const touched = full ? [] : kept.filter((t) => songs.has(t.id)).map((t) => t.id);
  const added = [...songs.values()].filter((s) => s && !have.has(s.id) && s.parent in paths);
  const removed = libraryTracks.length - kept.length;
  if (removed && (!kept.length || removed > Math.max(SYNC_MAX_LOSS_SONGS, libraryTracks.length * SYNC_MAX_LOSS_SHARE))) return { ...same, status: "needsScan" };

  for (const [t, now] of updates) {
    folderIds.add(t.folderId).add(now.parent);
    renameTrack(t, now.name, now.parent);
  }
  for (const s of added) folderIds.add(s.parent);
  const changed = !!(added.length || removed || updates.length || folderIds.size);
  if (!changed && !full) {
    setLibrarySyncLink(nextLink);
    return { ...same, touched };
  }
  replaceLibrary([...kept, ...added.map((s) => makeTrack(s, s.parent, null))], paths, nextLink);
  forgetFolderListings(folderIds);
  return { status: changed ? "changed" : "same", added: added.length, removed, folderIds, touched };
}
