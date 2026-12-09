// Where a song's cover picture comes from. On the phone, covers are found once
// (inside the song file, see CoverStore.java) and kept on the phone for good, so
// from then on they show instantly, with no signal too. On the web version there
// is no such store and OneDrive's thumbnails are used, as before.

import { isNative } from "../core/platform.js";
import { getThumbnailUrl } from "./graph.js";

function coverPlugin() {
  const p = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  return p && p.getCover && window.Capacitor.convertFileSrc ? p : null;
}

export function hasCoverStore() {
  return !!coverPlugin();
}

// A cover from the phone's own store (the page may read its pixels, unlike OneDrive's).
export const isPhoneCover = (url) => /_capacitor_file_/.test(url || "");

// { url } when the song has a cover, { none: true } when it really has no
// picture inside, {} when that couldn't be checked right now (no signal).
// now: for the song being played, so it never waits behind covers for later.
export async function storedCover(itemId, { now = false } = {}) {
  try {
    const found = await coverPlugin().getCover({ itemId, now });
    // The size in the link makes a replaced cover a new link, so an old picture
    // is never shown from memory.
    if (found.path) return { url: `${window.Capacitor.convertFileSrc(found.path)}?s=${found.size}` };
    return found.none ? { none: true } : {};
  } catch {
    return {};
  }
}

// Just a link to show (or null), for small pictures like playlist tiles.
export async function coverUrlFor(itemId) {
  return hasCoverStore() ? (await storedCover(itemId)).url || null : getThumbnailUrl(itemId);
}

// These songs changed in OneDrive, so their pictures may have too.
export function forgetCovers(itemIds) {
  if (hasCoverStore() && itemIds.length) coverPlugin().forgetCovers({ itemIds }).catch(() => {});
}
