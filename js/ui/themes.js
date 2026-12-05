// Color themes.

import { el } from "../core/dom.js";

// Every color in css/style.css is a custom property under :root/:root[data-
// theme=...] (see the block at the top of that file) — switching themes is
// just swapping which block is active, one attribute write. That's a single
// repaint of already-visible pixels, not a layout pass, so it costs nothing
// worth measuring (nothing here runs per-frame or continuously either way).
const THEME_KEY = "colorTheme";

const THEMES = [
  { id: "midnight", name: "Midnight", bg: "#121212", accent: "#1db954" },
  { id: "dark", name: "Dark", bg: "#000000", accent: "#1db954" },
  { id: "amazon", name: "Amazon Music", bg: "#050505", accent: "#25d1da" },
  { id: "daylight", name: "Daylight", bg: "#f6f7f8", accent: "#0f6b35" },
  { id: "windows", name: "Windows", bg: "#202020", accent: "#60cdff", folder: "#ffc83d" },
  { id: "windows-light", name: "Windows Light", bg: "#f3f3f3", accent: "#005fb8", folder: "#f2b01e" },
  { id: "ocean", name: "Ocean", bg: "#0b1622", accent: "#2dd4bf", folder: "#fbbf24" },
  { id: "sunset", name: "Sunset", bg: "#1c1117", accent: "#ff8a5b", folder: "#ffc857" },
  { id: "forest", name: "Forest", bg: "#0e1712", accent: "#4ade80", folder: "#e9c46a" },
];

function getSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return THEMES.some((t) => t.id === saved) ? saved : "midnight";
  } catch {
    return "midnight";
  }
}

function applyTheme(id) {
  const theme = THEMES.find((t) => t.id === id) || THEMES[0];
  document.documentElement.setAttribute("data-theme", theme.id);
  try {
    localStorage.setItem(THEME_KEY, theme.id);
  } catch {}
  // Matches the browser chrome / status bar to the theme too.
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) metaThemeColor.setAttribute("content", theme.bg);
}

export function renderThemeList() {
  const current = getSavedTheme();
  el.themeList.innerHTML = "";
  THEMES.forEach((theme) => {
    const isActive = theme.id === current;
    const row = document.createElement("div");
    row.className = "row theme-row" + (isActive ? " theme-row-active" : "");
    row.innerHTML = `
      <span class="theme-swatch" style="background:${theme.bg}"><span class="theme-swatch-accent" style="background:${theme.folder ? `linear-gradient(135deg, ${theme.accent} 50%, ${theme.folder} 50%)` : theme.accent}"></span></span>
      <div class="row-text"><div class="row-name">${theme.name}</div></div>
      ${isActive ? '<span class="theme-check">✓</span>' : ""}
    `;
    row.addEventListener("click", () => {
      if (isActive) return;
      applyTheme(theme.id);
      renderThemeList();
    });
    el.themeList.appendChild(row);
  });
}

// The inline script in index.html's <head> already set data-theme before
// first paint (avoiding a flash of the wrong theme) — this just catches the
// status-bar meta tag up to match, which that early script deliberately
// skips (it doesn't need the THEMES list, so it does the least work possible
// pre-paint).
applyTheme(getSavedTheme());