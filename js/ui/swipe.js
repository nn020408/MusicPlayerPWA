// Swipe gestures on the mini player, the full player and the album art.

import { el } from "../core/dom.js";
import { closeFullPlayer, openFullPlayer, skipBack, skipForward } from "./playerUI.js";

const reduceSwipeMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

// Finger-follow for a horizontal swipe: `target` slides with the finger (and
// fades a little), then either slides off that side when the skip commits or
// springs back if released short. transform/opacity only, so it is a
// compositor animation with no layout work per frame. Inline styles are always
// cleared at the end, so the element is never left offset.
function dragFollow(target, dx) {
  if (reduceSwipeMotion) return;
  target.style.transition = "none";
  target.style.transform = `translateX(${dx}px)`;
  target.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / 500));
}

function dragEnd(target, committedDirection) {
  if (reduceSwipeMotion || !target.style.transform) return;
  if (!committedDirection) {
    target.style.transition = "transform 200ms ease-out, opacity 200ms ease-out";
    target.style.transform = "";
    target.style.opacity = "";
    setTimeout(() => (target.style.transition = ""), 220);
    return;
  }
  // Out the side it was swiped to, then back in from the other side, where
  // it shows the loading state until the new song arrives.
  const width = target.getBoundingClientRect().width || 300;
  target.style.transition = "transform 160ms ease-in, opacity 160ms ease-in";
  target.style.transform = `translateX(${committedDirection * width}px)`;
  target.style.opacity = "0";
  setTimeout(() => {
    target.style.transition = "none";
    target.style.transform = `translateX(${-committedDirection * 40}px)`;
    void target.offsetWidth;
    target.style.transition = "transform 200ms ease-out, opacity 200ms ease-out";
    target.style.transform = "";
    target.style.opacity = "";
    setTimeout(() => (target.style.transition = ""), 220);
  }, 170);
}

// Taps are handled via a plain native "click" listener — that event is
// guaranteed by the browser to target the exact element the touch landed on
// (same as touchstart's target), so it can never "leak" to a different
// element underneath. Touch events here are used ONLY to detect an actual
// swipe (real finger movement past a threshold); once a swipe is confirmed
// we preventDefault so the browser doesn't also fire a trailing click.
function attachSwipe(element, handlers) {
  let startX = 0,
    startY = 0,
    tracking = false,
    swiped = false,
    ignore = false;

  element.addEventListener(
    "touchstart",
    (e) => {
      // .lyrics-panel is excluded too — it's the one scrollable area inside
      // the full player, and swipe-down-to-dismiss would otherwise hijack
      // any vertical drag past 15px (see touchmove below) before native
      // scrolling ever gets a chance to run.
      ignore = !!e.target.closest("button, input, .row-menu-btn, .lyrics-panel");
      if (ignore) return;
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      tracking = true;
      swiped = false;
    },
    { passive: true }
  );

  element.addEventListener(
    "touchmove",
    (e) => {
      if (ignore || !tracking) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!swiped && (Math.abs(dx) > 15 || Math.abs(dy) > 15)) {
        swiped = true;
      }
      if (swiped) e.preventDefault();
      if (swiped && handlers.dragTarget && Math.abs(dx) > Math.abs(dy)) dragFollow(handlers.dragTarget, dx);
    },
    { passive: false }
  );

  element.addEventListener("touchend", (e) => {
    if (ignore || !tracking) return;
    tracking = false;
    if (!swiped) return; // plain tap — let the native click event handle it

    const t = e.changedTouches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);

    if (absDy > 60 && absDy > absDx * 1.2 && dy > 0) {
      if (handlers.dragTarget) dragEnd(handlers.dragTarget, 0);
      handlers.onSwipeDown && handlers.onSwipeDown();
      return;
    }
    if (absDx > 60 && absDx > absDy * 1.2) {
      if (handlers.dragTarget) dragEnd(handlers.dragTarget, dx < 0 ? -1 : 1);
      if (dx < 0) handlers.onSwipeLeft && handlers.onSwipeLeft();
      else handlers.onSwipeRight && handlers.onSwipeRight();
      return;
    }
    if (handlers.dragTarget) dragEnd(handlers.dragTarget, 0);
  });

  // The system took the touch away (e.g. a notification pulled down): never
  // leave the dragged element sitting offset.
  element.addEventListener("touchcancel", () => {
    tracking = false;
    if (handlers.dragTarget) dragEnd(handlers.dragTarget, 0);
  });

  if (handlers.onTap) {
    element.addEventListener("click", (e) => {
      if (e.target.closest("button, input, .row-menu-btn")) return;
      handlers.onTap();
    });
  }
}

attachSwipe(el.nowPlayingBar, {
  onTap: openFullPlayer,
  onSwipeLeft: skipForward,
  onSwipeRight: skipBack,
});

attachSwipe(el.fullPlayer, {
  onSwipeDown: closeFullPlayer,
});

// Swiping the album art itself (not the whole screen) skips tracks — same
// left/right convention as the mini-player bar above. Layering this on top
// of the full-player's own swipe-down listener is safe: each attachSwipe
// call tracks its own touch sequence independently, and a horizontal drag
// never satisfies that listener's vertical-dominant condition, so there's no
// double-handling of the same gesture.
attachSwipe(el.fullPlayerArt, {
  onSwipeLeft: skipForward,
  onSwipeRight: skipBack,
  dragTarget: el.fullPlayerArt,
});