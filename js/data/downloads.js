// What the phone downloads by itself: the next songs, and every song's cover.
// The work and the choices live on the native side (DownloadsPlugin.java), since
// both carry on with the screen off. There is none of this on the web version.

import { isNative } from "../core/platform.js";

function downloadsPlugin() {
  const p = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.Downloads;
  return p && p.getStatus ? p : null;
}

export const hasDownloads = () => !!downloadsPlugin();

export const getDownloadStatus = () => downloadsPlugin().getStatus();

// changes: any of { smart, ahead, allCovers }. Resolves with the new status.
export const saveDownloadSettings = (changes) => downloadsPlugin().saveSettings(changes);

// The songs whose covers should be collected ([] when signing out).
export function shareSongsForCovers(tracks) {
  const plugin = downloadsPlugin();
  return plugin ? plugin.setSongs({ ids: tracks.map((t) => t.id).join("\n") }).catch(() => {}) : Promise.resolve();
}

// One line saying how far "Download all covers" is, or what it's waiting for.
export function coverStatusText(s) {
  if (!s.total) return "Starts once your library is ready.";
  const covers = `${s.covers.toLocaleString("en-US")} covers on this phone (${Math.round(s.bytes / 1048576)} MB)`;
  if (s.checked >= s.total) return `All done. ${covers}. The other songs have no cover inside the file.`;
  const far = `${s.checked.toLocaleString("en-US")} of ${s.total.toLocaleString("en-US")} songs checked. ${covers}.`;
  if (!s.allCovers) return `Off. ${covers}.`;
  if (s.full) return `${far} Stopped: not enough free space.`;
  if (s.playing) return `${far} Waiting until the music stops.`;
  if (s.running) return `${far} Downloading now…`;
  if (!s.charging) return `${far} Waiting for the charger.`;
  if (!s.wifi) return `${far} Waiting for Wi-Fi.`;
  if (s.weakCharger) return `${far} Waiting for the battery to go up. Use a stronger charger if this stays.`;
  return `${far} Starts by itself in a moment.`;
}
