// The mini player's and full player's backgrounds take on a tint of the song's cover and fade
// from one song's color to the next (like Amazon Music). Cost: one tiny 12x12
// color sample per song, never per frame -- the fade is a CSS transition on
// background-color (see .now-playing in style.css).
//
// Where the sample comes from: OneDrive won't let the page read its thumbnail
// pixels (cross-origin), so on the phone the native side shrinks the cover it
// already downloaded for the notification (NativePlayer.getArtworkPixels) --
// no extra download. A cover embedded in the file itself is a blob: URL the
// page can read directly (tintFromImage).

import { el } from "../core/dom.js";
import { isNative } from "../core/platform.js";
import { currentTrack } from "../player/player.js";

const SAMPLE_SIZE = 12;
const NO_COVER_RESET_MS = 5000;
let resetTimer = null;
let sampleCanvas = null;

// One color for a cover: an average that favors colorful pixels, so a bright
// cover on a black or white border still tints by its color, not grey.
function pickColor(pixels) {
  let r = 0, g = 0, b = 0, total = 0;
  for (const p of pixels) {
    const pr = (p >> 16) & 255, pg = (p >> 8) & 255, pb = p & 255;
    const max = Math.max(pr, pg, pb), min = Math.min(pr, pg, pb);
    const sat = max ? (max - min) / max : 0;
    const light = (max + min) / 510;
    let weight = 0.05 + sat * sat;
    if (light < 0.06 || light > 0.96) weight *= 0.1;
    r += pr * weight; g += pg * weight; b += pb * weight; total += weight;
  }
  return total ? [r / total, g / total, b / total] : null;
}

function hueAndSaturation([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (!d) return [0, 0];
  const l = (max + min) / 2;
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = Math.round(h * 60);
  return [h < 0 ? h + 360 : h, s];
}

// Dark themes get a deep shade (white text stays readable), Daylight a pale
// one (dark text stays readable) -- the CSS picks which per theme.
// Set on the mini player and the full player alike, so the two always match.
function applyColor(rgb) {
  const dark = rgb && hueAndSaturation(rgb);
  for (const { style } of [el.nowPlayingBar, el.fullPlayer]) {
    if (!dark) {
      style.removeProperty("--art-tint");
      style.removeProperty("--art-tint-light");
      continue;
    }
    const [h, s] = dark;
    style.setProperty("--art-tint", `hsl(${h} ${Math.round(Math.min(s, 0.5) * 100)}% 20%)`);
    style.setProperty("--art-tint-light", `hsl(${h} ${Math.round(Math.min(s, 0.45) * 100)}% 90%)`);
  }
}

function tintFor(item, pixels) {
  if (currentTrack() !== item) return; // skipped on since
  const rgb = pickColor(pixels);
  if (!rgb) return;
  clearTimeout(resetTimer);
  applyColor(rgb);
}

// On every song change. The previous song's tint stays until this one's
// arrives, so it fades straight from one color to the next; a song with no
// cover goes back to the plain theme color.
export function tintForTrack(item) {
  clearTimeout(resetTimer);
  resetTimer = setTimeout(() => {
    if (currentTrack() === item) applyColor(null);
  }, NO_COVER_RESET_MS);
  const plugin = isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
  if (!plugin || !plugin.getArtworkPixels) return;
  plugin
    .getArtworkPixels({ itemId: item.id })
    .then((data) => {
      if (data && data.pixels && data.pixels.length) tintFor(item, data.pixels);
    })
    .catch(() => {});
}

// For a cover the page is allowed to read (the file's own embedded picture).
export function tintFromImage(item, img) {
  try {
    if (!sampleCanvas) {
      sampleCanvas = document.createElement("canvas");
      sampleCanvas.width = sampleCanvas.height = SAMPLE_SIZE;
    }
    const ctx = sampleCanvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const data = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    const pixels = [];
    for (let i = 0; i < data.length; i += 4) pixels.push((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    tintFor(item, pixels);
  } catch {
    // A cover from another site the page can't read: keep the current tint.
  }
}
