// New, renamed, moved and deleted songs arrive from OneDrive's "what changed"
// feed (data/librarySync.js) without a rescan, and a bad answer changes nothing.
const vm = require("vm");
const { flat } = require("./helpers/flatten");
process.chdir(require("path").join(__dirname, ".."));

let bad = 0;
const check = (n, c, x = "") => { if (!c) bad++; console.log((c ? "PASS " : "FAIL ") + n + " " + x); };

const REAL = "REALROOT";
const song = (id, parent, name = id + ".mp3") => ({ id, name, parentReference: { id: parent }, file: { mimeType: "audio/mpeg" } });
const folder = (id, parent, name = id) => ({ id, name, parentReference: { id: parent }, folder: {} });
const gone = (id) => ({ id, deleted: {} });

// answer(url) -> { value, link } | { status } | raw page. listings: folder id -> Graph items
function setup({ musicFolder } = {}) {
  const store = {};
  const env = { answer: () => ({ value: [] }), listings: {}, calls: [], store };
  if (musicFolder) store.defaultFolderPath = JSON.stringify([{ id: musicFolder, name: "Music" }]);
  const reply = (json, status = 200) => ({ ok: status === 200, status, json: async () => json });
  const ctx = {
    console: { ...console, warn() {} }, Promise, Map, Set, AbortController,
    setTimeout: (fn) => setTimeout(fn, 0), clearTimeout,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    getAccessToken: async () => "t",
    fetch: async (url) => {
      env.calls.push(url);
      const kids = /items\/([^/]+)\/children/.exec(url);
      if (kids) return env.listings[kids[1]] ? reply({ value: env.listings[kids[1]] }) : reply({}, 404);
      if (!url.endsWith("/delta") && !url.startsWith("https://g/")) return reply({ id: musicFolder || REAL });
      const a = await env.answer(url);
      if (a.status) return reply({}, a.status);
      return reply(a.link ? { value: a.value, "@odata.deltaLink": "https://g/" + a.link } : a);
    },
  };
  vm.createContext(ctx);
  for (const f of ["js/data/graph.js", "js/data/library.js", "js/data/librarySync.js"]) vm.runInContext(flat(f), ctx);
  env.run = (c) => vm.runInContext(c, ctx);
  env.sync = () => env.run("syncLibraryChanges(() => true)");
  env.names = () => env.run("libraryTracks.map((t) => t.name).sort().join()");
  env.saved = () => JSON.parse(store.libraryIndexCache);
  return env;
}

const START = [{ id: REAL, name: "root", root: {}, folder: {} }, folder("rock", REAL, "Rock"), folder("live", "rock", "Live"), song("a", "rock"), song("b", "live"), song("c", REAL), { id: "txt", name: "x.json", parentReference: { id: REAL }, file: { mimeType: "application/json" } }];

async function started() {
  const e = setup();
  e.answer = (url) => (/delta$/.test(url) ? { value: START.slice(0, 4), "@odata.nextLink": "https://g/PAGE2" } : { value: START.slice(4), link: "LINK1" });
  e.first = await e.sync();
  e.run("libraryTracks.forEach((t) => { t.indexed = true; t.audio = { artist: 'Artist ' + t.id }; t._searchText = buildSearchText(t.name, t.audio.artist); })");
  return e;
}

(async () => {
  let e = await started();
  check("the first time, the whole list is used (all pages)", e.first.added === 3 && e.names() === "a.mp3,b.mp3,c.mp3");
  check("folder paths are right, with the music folder called 'root'", e.run("folderPathOf('live')") === "Rock/Live" && e.run("folderPathOf('root')") === "");
  check("the bookmark is saved with the library", e.saved().syncLink.url === "https://g/LINK1" && e.saved().tracks.length === 3);

  e.answer = (url) => { e.asked = url; return { value: [], link: "LINK2" }; };
  let r = await e.sync();
  check("no changes: only one quick request, continuing from the bookmark", r.status === "same" && e.asked === "https://g/LINK1" && e.run("librarySyncLink.url") === "https://g/LINK2");

  const savedBefore = e.store.libraryIndexCache;
  e.answer = () => ({ value: [{ id: "txt", name: "x.json", parentReference: { id: REAL }, file: { mimeType: "application/json" } }], link: "LINK3" });
  r = await e.sync();
  check("a change that isn't music saves and announces nothing", r.status === "same" && e.store.libraryIndexCache === savedBefore);

  const before = e.run("libraryTracks.find((t) => t.id === 'a')");
  e.answer = () => ({ value: [song("d", "rock"), song("a", "live", "A renamed.mp3"), gone("c")], link: "LINK4" });
  r = await e.sync();
  check("added, renamed + moved and deleted songs are applied", r.added === 1 && r.removed === 1 && e.names() === "A renamed.mp3,b.mp3,d.mp3", e.names());
  check("edited songs are reported, so their covers get refreshed", r.touched.join() === "a", r.touched.join());
  const a = e.run("libraryTracks.find((t) => t.id === 'a')");
  check("a renamed song keeps its artist and is still the same object", a === before && a.audio.artist === "Artist a" && a.folderId === "live" && a.indexed);
  check("...and is found by its new name and its artist", e.run("searchLibrary('renamed artist').length") === 1);
  check("a new song still has its artist to be read", e.run("!libraryTracks.find((t) => t.id === 'd').indexed"));
  check("the folders involved are reported", ["rock", "live", "root"].every((f) => r.folderIds.has(f)), [...r.folderIds].join());

  e = await started();
  e.answer = () => ({ value: [folder("rock", REAL, "Rock 2")], link: "L" });
  r = await e.sync();
  check("a renamed folder updates the paths beneath it and loses nothing", r.removed === 0 && e.run("folderPathOf('live')") === "Rock 2/Live" && e.names() === "a.mp3,b.mp3,c.mp3");
  e.answer = () => ({ value: [gone("rock")], link: "L2" });
  r = await e.sync();
  check("a deleted folder takes its songs and subfolders with it", e.names() === "c.mp3" && e.run("folderPathOf('live')") === undefined);

  e = await started();
  e.answer = () => ({ value: [folder("rock", "elsewhere", "Rock"), song("z", "elsewhere")], link: "L" });
  r = await e.sync();
  check("a folder moved out of the music folder goes; songs elsewhere never come in", e.names() === "c.mp3");

  e = await started();
  e.listings = { pack: [folder("sub", "pack", "Sub"), song("p1", "pack")], sub: [song("p2", "sub")] };
  e.answer = () => ({ value: [folder("pack", "rock", "Pack")], link: "L" });
  r = await e.sync();
  check("a folder moved in with songs already inside brings them all", r.added === 2 && e.names() === "a.mp3,b.mp3,c.mp3,p1.mp3,p2.mp3" && e.run("folderPathOf('sub')") === "Rock/Pack/Sub");

  // ---- answers that must not do harm
  e = await started();
  e.listings = {};
  e.answer = () => ({ value: [folder("pack", "rock", "Pack"), song("d", "rock")], link: "L" });
  r = await e.sync().catch(() => "threw");
  check("trouble halfway changes nothing and keeps the old bookmark", r === "threw" && e.names() === "a.mp3,b.mp3,c.mp3" && e.run("librarySyncLink.url") === "https://g/LINK1");
  for (const [what, page] of [["a nonsense answer", { id: "x" }], ["a list that ends early", { value: [] }], ["no permission", { status: 403 }]]) {
    e.answer = () => page;
    r = await e.sync().catch(() => "threw");
    check(`${what} changes nothing`, r === "threw" && e.names() === "a.mp3,b.mp3,c.mp3");
  }

  e = await started();
  e.answer = (url) => (/LINK1/.test(url) ? { status: 410 } : { value: [...START, song("new", "live")], link: "FRESH" });
  r = await e.sync();
  check("an expired bookmark: the full list is compared, artists kept", r.added === 1 && r.removed === 0 && e.run("libraryTracks.find((t) => t.id === 'a').audio.artist") === "Artist a" && e.run("librarySyncLink.url") === "https://g/FRESH");

  e = await started();
  e.answer = (url) => (/LINK1/.test(url) ? { status: 410 } : { value: [], link: "EMPTY" });
  r = await e.sync();
  check("an answer that would empty the library is never applied", r.status === "needsScan" && e.names() === "a.mp3,b.mp3,c.mp3");

  e = await started();
  e.answer = async () => { e.run("resetLibrary()"); return { value: [gone("a")], link: "L" }; };
  r = await e.sync();
  check("a reset meanwhile wins: the result is dropped, nothing is saved back", r.status === "skipped" && !("libraryIndexCache" in e.store));
  e = await started();
  e.answer = () => ({ value: [gone("a")], link: "L" });
  r = await e.run("syncLibraryChanges(() => false)");
  check("signed out meanwhile: nothing is applied", r.status === "skipped" && e.names() === "a.mp3,b.mp3,c.mp3");

  e = setup({ musicFolder: "music" });
  e.answer = () => ({ value: [{ id: "music", name: "Music", parentReference: { id: REAL }, folder: {} }, song("m", "music")], link: "L" });
  r = await e.sync();
  check("a chosen music folder works the same way", e.names() === "m.mp3" && e.calls.some((u) => u.endsWith("/items/music/delta")));
  e.store.defaultFolderPath = JSON.stringify([{ id: "other", name: "Other" }]);
  e.answer = (url) => { e.asked = url; return { value: [], link: "X" }; };
  await e.sync();
  check("a bookmark from another music folder is not reused", /items\/other\/delta$/.test(e.asked), e.asked);

  process.exit(bad ? 1 : 0);
})().catch((err) => { console.log("FAIL crashed " + err.stack); process.exit(1); });
