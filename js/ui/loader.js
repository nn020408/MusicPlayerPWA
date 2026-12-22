// The NubePlayer cloud, floating gently while its note sways: shown wherever
// the app is loading something (folders, lyrics, the library scan), instead of
// a plain spinning circle. Colored by the theme (--accent cloud, --accent-ink
// note), so it matches every theme. Animated with transforms only (cheap).
// The tiny spinners on the play button and on a tapped song stay: at that size
// the logo wouldn't read.
export const LOADER_HTML = `<svg class="nube-loader" viewBox="126 128 260 232" aria-hidden="true"><g class="nube-cloud"><ellipse cx="256" cy="295" rx="125" ry="58"/><circle cx="178" cy="245" r="55"/><circle cx="252" cy="205" r="70"/><circle cx="330" cy="248" r="50"/></g><g class="nube-note"><rect x="270" y="205" width="14" height="110" rx="4"/><ellipse cx="256" cy="322" rx="26" ry="18"/><path d="M284 205 Q 322 210 318 245 Q 308 222 284 224 Z"/></g></svg>`;
