// Settings > Downloads: the wording of the cover progress (data/downloads.js),
// and that nothing of it is attempted on the web version.
const vm = require("vm");
const { flat } = require("./helpers/flatten");
process.chdir(require("path").join(__dirname, ".."));

let bad = 0;
const check = (n, c, x = "") => { if (!c) bad++; console.log((c ? "PASS " : "FAIL ") + n + " " + x); };

function load(plugin) {
  const ctx = { isNative: () => !!plugin, window: { Capacitor: { Plugins: { Downloads: plugin } } } };
  vm.createContext(ctx);
  vm.runInContext(flat("js/data/downloads.js"), ctx);
  return (c) => vm.runInContext(c, ctx);
}

(async () => {
  const sent = [];
  const phone = load({ getStatus: async () => ({}), setSongs: async ({ ids }) => { sent.push(ids); } });
  await phone("shareSongsForCovers([{ id: 'A!1' }, { id: 'A!2' }])");
  await phone("shareSongsForCovers([])");
  check("phone: the song list is handed over, and emptied on sign-out", sent.length === 2 && sent[0] === "A!1\nA!2" && sent[1] === "");

  const base = { total: 5881, checked: 1200, covers: 900, bytes: 50 * 1048576, allCovers: true, full: false, running: false, playing: false, charging: true, wifi: true };
  const text = (o) => phone(`coverStatusText(${JSON.stringify({ ...base, ...o })})`);
  check("status: progress is shown", text({ running: true }).includes("1,200 of 5,881") && /Downloading now/.test(text({ running: true })), text({ running: true }));
  check("status: says what it's waiting for", /charger/.test(text({ charging: false })) && /Wi-Fi/.test(text({ wifi: false })) && /music stops/.test(text({ playing: true })) && /stronger charger/.test(text({ weakCharger: true })) && /in a moment/.test(text({})));
  check("status: off, full and done", /^Off/.test(text({ allCovers: false })) && /free space/.test(text({ full: true })) && /^All done/.test(text({ checked: 5881, running: true })));
  check("status: no library yet", /library is ready/.test(text({ total: 0 })));

  const web = load(null);
  await web("shareSongsForCovers([{ id: 'a' }])");
  check("web: there are no downloads to manage", !web("hasDownloads()"));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FAIL crashed " + e.stack); process.exit(1); });
