// Player control icons (Amazon Music's flat style). SVG instead of emoji so
// they take the theme's colors and look the same on every phone.

const svg = (body) => `<svg class="ctrl-svg" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;

export const PLAY_ICON = svg(`<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5a.8.8 0 0 0-1.2.7Z" fill="currentColor"/>`);
export const PAUSE_ICON = svg(`<rect x="6" y="4.5" width="4" height="15" rx="1.2" fill="currentColor"/><rect x="14" y="4.5" width="4" height="15" rx="1.2" fill="currentColor"/>`);
export const PREV_ICON = svg(`<rect x="5" y="5" width="2.6" height="14" rx="1" fill="currentColor"/><path d="M19 6.1v11.8a.8.8 0 0 1-1.2.7L9.4 12.7a.8.8 0 0 1 0-1.4l8.4-5.9a.8.8 0 0 1 1.2.7Z" fill="currentColor"/>`);
export const NEXT_ICON = svg(`<rect x="16.4" y="5" width="2.6" height="14" rx="1" fill="currentColor"/><path d="M5 6.1v11.8a.8.8 0 0 0 1.2.7l8.4-5.9a.8.8 0 0 0 0-1.4L6.2 5.4A.8.8 0 0 0 5 6.1Z" fill="currentColor"/>`);
export const SHUFFLE_ICON = svg(`<path d="M16 4h4v4M4 20 20 4M20 16v4h-4M14.5 14.5 20 20M4 4l5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`);
const repeatPaths = `<path d="M17 3l3 3-3 3M4 11V9.5A3.5 3.5 0 0 1 7.5 6H20M7 21l-3-3 3-3M20 13v1.5a3.5 3.5 0 0 1-3.5 3.5H4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
export const REPEAT_ICON = svg(repeatPaths);
// List row icons (folders and songs).
const rowSvg = (body) => `<svg class="row-svg" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
// Two-tone folder: the colorful themes fill it and light up the front face,
// like a Windows folder (see .folder-icon in style.css); other themes keep the outline.
export const FOLDER_ROW_SVG = rowSvg(`<path class="folder-back" d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 9.7v8.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path class="folder-front" d="M3.9 11h16.2v7.5a.6.6 0 0 1-.6.6h-15a.6.6 0 0 1-.6-.6Z" fill="#fff" opacity="0"/>`);
export const NOTE_ROW_SVG = rowSvg(`<circle cx="7" cy="17.5" r="2.6" stroke="currentColor" stroke-width="1.8"/><circle cx="17" cy="15.5" r="2.6" stroke="currentColor" stroke-width="1.8"/><path d="M9.6 17.5V5.2L19.6 3.5v12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`);
export const MIC_ROW_SVG = rowSvg(`<rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`);
export const REPEAT_ONE_ICON =svg(`${repeatPaths}<text x="12" y="14.6" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" font-family="sans-serif">1</text>`);
