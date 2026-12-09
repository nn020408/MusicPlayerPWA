// Saving the artist list to OneDrive from the phone (data/artistsShare.js).
const vm = require("vm");
const { flat } = require("./helpers/flatten");
process.chdir(require("path").join(__dirname, ".."));

let bad = 0;
const check = (n, c, x = "") => { if (!c) bad++; console.log((c ? "PASS " : "FAIL ") + n + " " + x); };

const store = {};
const saved = [];
const ctx = {
  console: { warn() {} }, navigator: { onLine: true },
  localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
  normalizeText: (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(),
  getLibraryRootId: () => ctx.rootId, rootId: "music",
  libraryFolderPaths: { music: "", f1: "Vallenato" },
  libraryTracks: [
    { id: "1", name: "B.mp3", folderId: "f1", indexed: true, audio: { artist: "Diomedes" } },
    { id: "2", name: "A.mp3", folderId: "music", indexed: true, audio: null },
    { id: "3", name: "Not read.mp3", folderId: "f1", audio: null },
    { id: "4", name: "Canción.mp3", folderId: "f1", indexed: true, audio: { artist: "Phone says" } },
    { id: "5", name: "Lost.mp3", folderId: "unknown", indexed: true, audio: { artist: "X" } },
  ],
  file: null, fetched: 0,
  fetchArtistsFile: async () => { ctx.fetched++; if (ctx.file instanceof Error) throw ctx.file; return ctx.file; },
  saveArtistsFile: async (root, data) => { if (ctx.refuse) throw new Error("507"); saved.push([root, data]); },
};
vm.createContext(ctx);
vm.runInContext(flat("js/data/artistsShare.js"), ctx);
let extra = 0;
const readOne = () => ctx.libraryTracks.push({ id: "x" + ++extra, name: `Extra ${extra}.mp3`, folderId: "unknown", indexed: true, audio: null }); // read, but in no known folder: never in the list
const run = (c) => vm.runInContext(c, ctx);

(async () => {
  check("no list yet: it's made from the songs already read", (await run("shareArtists()")) === 3 && JSON.stringify(saved[0][1].files) === JSON.stringify({ "A.mp3": "", "Vallenato/B.mp3": "Diomedes", "Vallenato/Canción.mp3": "Phone says" }), JSON.stringify(saved[0]));
  check("saved in the format both the app and the PC tool read", saved[0][0] === "music" && saved[0][1].version === 2);
  await run("shareArtists()");
  check("nothing new: OneDrive isn't asked at all", ctx.fetched === 1);

  readOne();
  ctx.file = { version: 2, files: { "Vallenato/cancion.mp3": "PC says", "Other phone/Z.mp3": "Z" } };
  check("only missing songs are added", (await run("shareArtists()")) === 2);
  check("what was in the list stays as it was", saved[1][1].files["Vallenato/cancion.mp3"] === "PC says" && saved[1][1].files["Other phone/Z.mp3"] === "Z" && !("Vallenato/Canción.mp3" in saved[1][1].files));

  readOne();
  ctx.file = saved[1][1];
  await run("shareArtists()");
  check("list already complete: not uploaded again", saved.length === 2);

  const markBefore = store.artistsShared;
  for (const trouble of [new Error("offline"), { version: 3, files: {} }, { nonsense: true }]) {
    readOne();
    ctx.file = trouble;
    await run("shareArtists()");
  }
  check("unreadable or newer list: never overwritten", saved.length === 2 && store.artistsShared === markBefore);
  ctx.file = null;
  ctx.refuse = true;
  check("OneDrive refuses (full): no error, tried again later", (await run("shareArtists()")) === 0 && store.artistsShared === markBefore);
  ctx.refuse = false;
  ctx.saveArtistsFile = async (root, data) => { saved.push([root, data]); readOne(); };
  await run("shareArtists()");
  check("a song read while saving isn't forgotten", saved.length === 3 && store.artistsShared !== run("sharedMark()"));
  ctx.fetchArtistsFile = async () => { ctx.rootId = "other"; return null; };
  await run("shareArtists()");
  check("music folder changed meanwhile: nothing written", saved.length === 3);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FAIL crashed " + e.stack); process.exit(1); });
