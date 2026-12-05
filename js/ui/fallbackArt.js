// Placeholder art for songs (and playlists) with no cover: always the same
// color, with a music note on top.

import { el } from "../core/dom.js";

const NOTE_SVG = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
  <circle cx="6.5" cy="18.5" r="2.5" fill="white"/>
  <circle cx="16.5" cy="16.5" r="2.5" fill="white"/>
  <path d="M9 18.5V4.5L19 2.5V16.5" stroke="white" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export const FALLBACK_GRADIENT = "linear-gradient(135deg, #2f3a45, #161b21)";

export function paintFallbackArt() {
  el.miniArtFallback.style.background = FALLBACK_GRADIENT;
  el.miniArtFallback.innerHTML = NOTE_SVG;
  el.fullArtFallback.style.background = FALLBACK_GRADIENT;
  el.fullArtFallback.innerHTML = NOTE_SVG;
}
