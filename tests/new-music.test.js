// New songs appear by themselves a few seconds after opening the app, without
// disturbing what's on screen. Checked in the real app (jsdom, fake OneDrive).
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
process.chdir(ROOT);
if (!fs.existsSync(path.join(ROOT, "tools", "node_modules", "jsdom"))) {
  console.log("SKIP new-music test (run: cd tools && npm install)");
  process.exit(0);
}
const { startApp, TREE, CHANGES } = require("./helpers/ui-env");

let bad = 0;
const check = (name, ok, detail = "") => {
  if (!ok) bad++;
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  [" + detail + "]" : ""));
};

(async () => {
  const startedAt = new Date().toISOString();
  const app = await startApp();
  const { $, $$, sleep, window, requests } = app;
  const saved = () => JSON.parse(window.localStorage.getItem("libraryIndexCache"));
  const asked = () => requests.filter((u) => u.includes("/delta")).length;
  check("opening the app asks OneDrive nothing extra right away", asked() === 0);
  const rowsBefore = $$("#file-list .track-row").length;

  // a song is added at the top, with everything else as the app knows it
  const song = (name, parent) => ({ id: `${parent}/${name}`, name, parentReference: { id: parent }, file: { mimeType: "audio/mpeg" } });
  TREE.root.songs.push(["Brand New.mp3", "Someone"]);
  const value = [];
  for (const [fid, f] of Object.entries(TREE)) {
    f.folders.forEach((c) => value.push({ id: c, name: TREE[c].name, parentReference: { id: fid }, folder: {} }));
    f.songs.forEach(([name]) => value.push(song(name, fid)));
  }
  CHANGES.page = { value, "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=1" };
  for (let i = 0; i < 80 && !$("#toast").textContent.includes("new song"); i++) await sleep(100);
  check("a few seconds later the new song is in the library", saved().tracks.some((t) => t.name === "Brand New.mp3") && saved().tracks.length === 12, saved().tracks.length + " songs");
  check("...and a short message says so", $("#toast").textContent === "1 new song added to your library", $("#toast").textContent);
  await sleep(300);
  check("...and the folder on screen shows it", $$("#file-list .track-row").length === rowsBefore + 1);
  check("artists already read are kept", saved().tracks.filter((t) => t.audio && t.audio.artist === "Metallica").length === 2);

  const count = asked();
  document.dispatchEvent(new window.Event("visibilitychange"));
  await sleep(200);
  check("coming straight back to the app doesn't ask again", asked() === count);

  const errors = JSON.parse(window.localStorage.getItem("errorLog") || "[]").filter((e) => e.time >= startedAt);
  check("nothing was written to the error log", errors.length === 0, errors.map((e) => e.message.slice(0, 100)).join(" | "));
  await app.stop();
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.log("FAIL new-music test crashed: " + ((e && e.stack) || e));
  process.exit(1);
});
