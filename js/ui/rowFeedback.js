// Tap ripple on every list row (songs, folders, playlists, settings), so the
// spot you touched always visibly reacts. One delegated listener for the
// whole app instead of one per row, and only on click, which fires for real
// taps and never for a scroll, so a ripple can't be left behind mid-scroll.
// Each ripple removes itself when its short animation ends.

const reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

document.addEventListener("click", (e) => {
  if (reduceMotion || !e.target || !e.target.closest) return;
  const row = e.target.closest(".row");
  if (!row || e.target.closest(".row-menu-btn, .drag-handle")) return;
  const rect = row.getBoundingClientRect();
  const x = e.clientX ? e.clientX - rect.left : rect.width / 2;
  const y = e.clientY ? e.clientY - rect.top : rect.height / 2;
  const radius = Math.hypot(Math.max(x, rect.width - x), Math.max(y, rect.height - y));
  const ripple = document.createElement("span");
  ripple.className = "row-ripple";
  ripple.style.width = ripple.style.height = `${radius * 2}px`;
  ripple.style.left = `${x - radius}px`;
  ripple.style.top = `${y - radius}px`;
  row.appendChild(ripple);
  const remove = () => ripple.remove();
  ripple.addEventListener("animationend", remove);
  setTimeout(remove, 700); // in case animationend never fires
});
