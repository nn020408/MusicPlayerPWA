// Song titles that don't fit (full player and mini player) scroll slowly to
// show the whole name, pausing at each end; titles that fit stay still. The
// movement is a CSS transform animation, so the phone's graphics chip does
// the work. Song lists keep their "…" instead, on purpose.

const observed = new WeakSet();
const resizeObserver = typeof window.ResizeObserver === "function" ? new window.ResizeObserver((entries) => entries.forEach((e) => fit(e.target))) : null;

const GAP_PX = 24; // how far past the end the text travels, so the last letter isn't flush with the edge
const SPEED_PX_PER_S = 32;

function fit(host) {
  const inner = host.querySelector(".marquee-inner");
  if (!inner) return;
  host.classList.remove("marquee");
  const overflow = inner.scrollWidth - host.clientWidth;
  if (host.clientWidth === 0 || overflow <= 2) return; // hidden right now, or it fits
  const shift = overflow + GAP_PX;
  host.style.setProperty("--marquee-shift", `-${shift}px`);
  // The scroll itself takes 70% of each cycle; the rest is the pauses at both ends.
  host.style.setProperty("--marquee-duration", `${(shift / SPEED_PX_PER_S / 0.7).toFixed(1)}s`);
  void host.offsetWidth; // restart the animation from the beginning for a new title
  host.classList.add("marquee");
}

export function setScrollingText(host, text) {
  let inner = host.querySelector(".marquee-inner");
  if (!inner) {
    host.textContent = "";
    host.classList.add("marquee-host");
    inner = document.createElement("span");
    inner.className = "marquee-inner";
    host.appendChild(inner);
  }
  inner.textContent = text;
  // Re-measured whenever the title's size changes too, e.g. the full player
  // opening (it can't be measured while hidden) or the phone rotating.
  if (resizeObserver && !observed.has(host)) {
    observed.add(host);
    resizeObserver.observe(host);
  }
  fit(host);
}
