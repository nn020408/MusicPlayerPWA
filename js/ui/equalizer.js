// The equalizer panel, opened from the full player's action row. Native only:
// the effect itself lives in Android's audio pipeline (NativeEqualizer.java),
// which also stores the settings, so this module is just the controls. It
// does nothing while closed, and slider moves are sent at most once per frame.

import { el } from "../core/dom.js";
import { isNative } from "../core/platform.js";

function plugin() {
  return isNative() && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePlayer;
}

const formatFreq = (hz) => (hz >= 1000 ? `${+(hz / 1000).toFixed(1)} kHz` : `${hz} Hz`);
const formatDb = (mb) => `${mb > 0 ? "+" : ""}${(mb / 100).toFixed(mb % 100 ? 1 : 0)} dB`;

let state = null;

function renderEnabled() {
  el.eqEnabled.checked = !!state.enabled;
  el.eqModal.classList.toggle("eq-off", !state.enabled);
  el.eqBtn.classList.toggle("icon-active", !!state.enabled);
}

function renderPresets() {
  el.eqPresets.innerHTML = "";
  const names = ["Custom", ...(state.presets || [])];
  names.forEach((name, i) => {
    const index = i - 1; // -1 = custom
    const chip = document.createElement("button");
    chip.className = "eq-chip" + (state.preset === index ? " active" : "");
    chip.textContent = name;
    chip.addEventListener("click", async () => {
      if (index < 0 || state.preset === index) return; // "Custom" is what you get by moving a slider
      state = await plugin().setEqualizerPreset({ preset: index });
      renderAll();
    });
    el.eqPresets.appendChild(chip);
  });
}

function renderBands() {
  el.eqBands.innerHTML = "";
  (state.bands || []).forEach((band, i) => {
    const row = document.createElement("div");
    row.className = "eq-band";
    row.innerHTML = `<span class="eq-freq">${formatFreq(band.freqHz)}</span><input type="range" min="${state.minLevel}" max="${state.maxLevel}" step="50" value="${band.level}" /><span class="eq-db">${formatDb(band.level)}</span>`;
    const slider = row.querySelector("input");
    const db = row.querySelector(".eq-db");
    let frame = 0;
    slider.addEventListener("input", () => {
      const level = Number(slider.value);
      db.textContent = formatDb(level);
      band.level = level;
      if (state.preset !== -1) {
        state.preset = -1;
        renderPresets();
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => plugin().setEqualizerBand({ band: i, level }));
    });
    el.eqBands.appendChild(row);
  });
}

function renderAll() {
  renderEnabled();
  const ready = !!state.available;
  el.eqMessage.classList.toggle("hidden", ready);
  el.eqMessage.textContent = ready ? "" : "Play a song to adjust the equalizer.";
  if (ready) {
    renderPresets();
    renderBands();
  } else {
    el.eqPresets.innerHTML = "";
    el.eqBands.innerHTML = "";
  }
}

async function openEqualizer() {
  state = await plugin().getEqualizer();
  renderAll();
  el.eqModal.classList.remove("hidden");
}

function closeEqualizer() {
  el.eqModal.classList.add("hidden");
}

if (plugin()) {
  el.eqBtn.classList.remove("hidden");
  el.eqBtn.addEventListener("click", openEqualizer);
  el.eqDoneBtn.addEventListener("click", closeEqualizer);
  el.eqModal.addEventListener("click", (e) => {
    if (e.target === el.eqModal) closeEqualizer(); // tap outside the panel
  });
  el.eqEnabled.addEventListener("change", () => {
    state.enabled = el.eqEnabled.checked;
    plugin().setEqualizerEnabled({ enabled: state.enabled });
    renderEnabled();
  });
  // Shows whether the equalizer is on without opening it.
  plugin().getEqualizer().then((s) => {
    state = s;
    renderEnabled();
  }).catch(() => {});
}
