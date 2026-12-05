// The equalizer screen (Amazon Music's style): an on/off checkbox, presets as
// tabs across the top (USER is your own curve), and five vertical sliders on
// a +12/0/-12 dB scale. Native only: the sound processing and the saved
// settings live in native code (NativeEqualizer / EqualizerAudioProcessor);
// this module is just the controls. Nothing runs while it's closed, and a
// dragged slider sends at most one update per frame.

import { el } from "../core/dom.js";
import { isNative } from "../core/platform.js";

function plugin() {
  return isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
}

const formatFreq = (hz) => (hz >= 1000 ? `${+(hz / 1000).toFixed(1)}kHz` : `${hz}Hz`);

let state = null;

function renderEnabled() {
  el.eqEnabled.checked = !!state.enabled;
  el.eqModal.classList.toggle("eq-off", !state.enabled);
}

function renderTabs() {
  el.eqPresets.innerHTML = "";
  const tabs = [...(state.presets || []).map((name, i) => ({ name, index: i })), { name: "User", index: -1 }];
  tabs.forEach(({ name, index }) => {
    const tab = document.createElement("button");
    tab.className = "eq-tab" + (state.preset === index ? " active" : "");
    tab.textContent = name.toUpperCase();
    tab.addEventListener("click", async () => {
      if (state.preset === index) return;
      state = await plugin().setEqualizerPreset({ preset: index });
      renderAll();
    });
    el.eqPresets.appendChild(tab);
  });
  const active = el.eqPresets.querySelector(".eq-tab.active");
  if (active) active.scrollIntoView({ inline: "center", block: "nearest" });
}

function percentFor(level) {
  return ((state.maxLevel - level) / (state.maxLevel - state.minLevel)) * 100;
}

function renderSliders() {
  el.eqBands.innerHTML = "";
  (state.bands || []).forEach((band, i) => {
    const col = document.createElement("div");
    col.className = "eq-col";
    col.innerHTML = `<div class="eq-track"><span class="eq-thumb"></span></div><span class="eq-freq">${formatFreq(band.freqHz)}</span>`;
    const track = col.querySelector(".eq-track");
    const thumb = col.querySelector(".eq-thumb");
    const place = () => (thumb.style.top = `${percentFor(band.level)}%`);
    place();

    let frame = 0;
    const setFromPointer = (e) => {
      const rect = track.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      const raw = state.maxLevel - ratio * (state.maxLevel - state.minLevel);
      const level = Math.round(raw / 50) * 50; // 0.5 dB steps
      if (level === band.level) return;
      band.level = level;
      place();
      if (state.preset !== -1) {
        state.preset = -1; // moving a slider switches to your own curve
        renderTabs();
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => plugin().setEqualizerBand({ band: i, level }));
    };
    track.addEventListener("pointerdown", (e) => {
      track.setPointerCapture(e.pointerId);
      thumb.classList.add("dragging");
      setFromPointer(e);
    });
    track.addEventListener("pointermove", (e) => {
      if (track.hasPointerCapture(e.pointerId)) setFromPointer(e);
    });
    const end = () => thumb.classList.remove("dragging");
    track.addEventListener("pointerup", end);
    track.addEventListener("pointercancel", end);
    el.eqBands.appendChild(col);
  });
}

function renderAll() {
  renderEnabled();
  const ready = !!state.available;
  el.eqMessage.classList.toggle("hidden", ready);
  el.eqMessage.textContent = ready ? "" : "The equalizer isn't available right now.";
  if (ready) {
    renderTabs();
    renderSliders();
  }
}

async function openEqualizer() {
  state = await plugin().getEqualizer();
  el.eqModal.classList.remove("hidden");
  renderAll(); // after it's visible, so the active tab can scroll into view
}

function closeEqualizer() {
  el.eqModal.classList.add("hidden");
}

if (plugin()) {
  el.eqBtn.classList.remove("hidden");
  el.eqBtn.addEventListener("click", openEqualizer); // in the ⋯ menu
  el.fullEqBtn.classList.remove("hidden");
  el.fullEqBtn.addEventListener("click", openEqualizer); // round button under the controls
  el.eqDoneBtn.addEventListener("click", closeEqualizer);
  el.eqEnabled.addEventListener("change", () => {
    state.enabled = el.eqEnabled.checked;
    plugin().setEqualizerEnabled({ enabled: state.enabled });
    renderEnabled();
  });
}
