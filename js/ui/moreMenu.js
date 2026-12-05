// The full player's ⋯ menu: Add to playlist, Equalizer, Audio quality and
// Delete, the less-used actions kept off the main screen (Amazon Music's
// layout). Each row's own action is wired where it always was (playerUI.js,
// equalizer.js); this module only opens and closes the menu and fills in the
// audio quality line.

import { el } from "../core/dom.js";
import { isNative } from "../core/platform.js";

function plugin() {
  return isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
}

const FORMAT_NAMES = {
  "audio/mpeg": "MP3",
  "audio/mp4a-latm": "AAC",
  "audio/flac": "FLAC",
  "audio/alac": "ALAC",
  "audio/opus": "Opus",
  "audio/vorbis": "Ogg Vorbis",
  "audio/raw": "WAV",
  "audio/x-ms-wma": "WMA",
};

export function describeAudioInfo(info) {
  if (!info || !info.mimeType) return null;
  const parts = [FORMAT_NAMES[info.mimeType] || info.mimeType.replace(/^audio\//, "").toUpperCase()];
  if (info.bitrate) parts.push(`${Math.round(info.bitrate / 1000)} kbps`);
  if (info.sampleRate) parts.push(`${+(info.sampleRate / 1000).toFixed(1)} kHz`);
  return parts.join(" · ");
}

async function openMoreMenu() {
  el.moreModal.classList.remove("hidden");
  const p = plugin();
  if (!p) return;
  try {
    const text = describeAudioInfo(await p.getAudioInfo());
    el.audioQualityText.textContent = text || "—";
    el.audioQualityRow.classList.toggle("hidden", !text);
  } catch {
    el.audioQualityRow.classList.add("hidden");
  }
}

function closeMoreMenu() {
  el.moreModal.classList.add("hidden");
}

el.fullMoreBtn.addEventListener("click", openMoreMenu);
el.moreDismissBtn.addEventListener("click", closeMoreMenu);
el.moreModal.addEventListener("click", (e) => {
  // Tapping outside the panel, or any action row (its own handler still runs).
  if (e.target === el.moreModal || e.target.closest("button.more-row")) closeMoreMenu();
});
