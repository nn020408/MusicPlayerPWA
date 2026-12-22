// Lyrics kept on the phone, "nothing found" remembered, and wrong lyrics
// rejected (js/data/lyrics.js), against a fake network and a fake store.
const vm = require("vm");
const { flat } = require("./helpers/flatten");
process.chdir(require("path").join(__dirname, ".."));

let bad = 0;
const check = (n, c, x = "") => { if (!c) bad++; console.log((c ? "PASS " : "FAIL ") + n + " " + x); };

const store = new Map();
const requests = [];
let routes = [];
const json = (body) => ({ ok: true, status: 200, json: async () => body });
const ctx = {
  console, URLSearchParams, encodeURIComponent, Promise, Map, Set, Date,
  readSavedLyrics: async (id) => (store.has(id) ? JSON.parse(JSON.stringify(store.get(id))) : null),
  saveLyrics: async (id, record) => { store.set(id, record); },
  fetch: async (url) => {
    const u = String(url);
    requests.push(u);
    for (const [test, respond] of routes) if (test(u)) return respond(u);
    return { ok: false, status: 404, json: async () => ({}) };
  },
};
vm.createContext(ctx);
vm.runInContext(flat("js/data/textMatch.js"), ctx);
vm.runInContext(flat("js/data/lyrics.js"), ctx);
const run = (c) => vm.runInContext(c, ctx);
const track = (id, name, artist) => ({ id, name, audio: artist ? { artist } : null });
const sources = (tags, duration = 210) => ({ getRealTags: async () => tags, getDuration: () => duration });
const get = (t, s) => ctx.getLyricsForTrack(t, s);
const reset = () => { requests.length = 0; run("lyricsCache.clear()"); };

(async () => {
  const song = track("s1", "Song.mp3", "Band");
  const tags = { title: "Song", artist: "Band" };
  routes = [[(u) => u.includes("/api/get"), () => json({ id: 11, duration: 211, syncedLyrics: "[00:01.00] one\n[00:02.00] two", plainLyrics: "one\ntwo" })]];
  const first = await get(song, sources(tags));
  check("found lyrics are kept on the phone", first.synced.length === 2 && store.get("s1").hit.id === "11", JSON.stringify(store.get("s1")));
  reset();
  routes = [[() => true, () => { throw new TypeError("offline"); }]];
  const again = await get(song, sources(tags));
  check("kept lyrics open with no signal, without asking anyone", again.synced.length === 2 && requests.length === 0);

  reset();
  routes = [];
  const none = await get(track("s2", "Unknown.mp3", "Nobody"), sources({ title: "Unknown", artist: "Nobody" }));
  check("nothing found: the searches all go out at once", !none.found && requests.length >= 5, requests.length + " requests");
  reset();
  await get(track("s2", "Unknown.mp3", "Nobody"), sources({ title: "Unknown", artist: "Nobody" }));
  check("a real 'nothing found' is remembered (no requests the next time)", requests.length === 0);

  reset();
  routes = [[() => true, () => { throw new TypeError("offline"); }]];
  await get(track("s3", "Offline.mp3", "Nobody"), sources({ title: "Offline", artist: "Nobody" }));
  check("no signal is never remembered as 'nothing found'", !store.has("s3"));
  reset();
  routes = [[(u) => u.includes("/api/search"), () => ({ ok: false, status: 503, json: async () => ({}) })]];
  await get(track("s4", "Busy.mp3", "Nobody"), sources({ title: "Busy", artist: "Nobody" }));
  check("the service being busy isn't remembered either", !store.has("s4"));

  reset();
  routes = [[(u) => u.includes("/api/search"), () => json([])]];
  await get(track("s5", "Ahead.mp3", "Band"), sources(null, 0));
  check("a 'nothing found' looked up ahead of time (no real tags yet) is looked up again when played", store.get("s5").full === false);

  // looked up ahead with no length known, then played: another recording is caught
  reset();
  routes = [
    [(u) => u.includes("/api/get"), () => json({ id: 21, duration: 120, syncedLyrics: "[00:01.00] short edit" })],
    [(u) => u.includes("/api/search"), () => json([{ id: 22, trackName: "Mix", artistName: "DJ", duration: 300, syncedLyrics: "[00:01.00] the long mix" }])],
  ];
  const mix = track("s6", "Mix.mp3", "DJ");
  const ahead = await get(mix, sources(null, 0));
  check("ahead of time, the first match is taken", ahead.synced[0].text === "short edit");
  const played = await get(mix, sources({ title: "Mix", artist: "DJ" }, 300));
  check("when played, lyrics for a different-length recording are looked up again", played.synced[0].text === "the long mix", played.synced && played.synced[0].text);

  // wrong lyrics
  reset();
  routes = [
    [(u) => u.includes("/api/get"), () => json({ id: 31, duration: 200, syncedLyrics: "[00:01.00] wrong song" })],
    [(u) => u.includes("/api/search"), () => json([{ id: 31, trackName: "Casualidad", artistName: "Rapper", duration: 200, syncedLyrics: "[00:01.00] wrong song" }, { id: 32, trackName: "Casualidad", artistName: "Vallenato", duration: 201, syncedLyrics: "[00:01.00] right song" }])],
  ];
  const v = track("s7", "Casualidad.mp3", "Vallenato");
  const vs = sources({ title: "Casualidad", artist: "Vallenato" }, 200);
  check("before: the wrong lyrics were picked", (await get(v, vs)).synced[0].text === "wrong song");
  const fixed = await ctx.rejectLyrics(v, vs);
  check("marked wrong: the next best match is shown instead", fixed.synced[0].text === "right song", fixed.synced && fixed.synced[0].text);
  check("...and the wrong ones are remembered for that song", store.get("s7").rejected.includes("31") && store.get("s7").hit.id === "32");
  reset();
  routes = [[() => true, () => { throw new TypeError("offline"); }]];
  check("...for good: they never come back", (await get(v, vs)).synced[0].text === "right song");
  routes = [
    [(u) => u.includes("/api/get"), () => json({ id: 32, duration: 201, syncedLyrics: "[00:01.00] right song" })],
    [(u) => u.includes("/api/search"), () => json([])],
  ];
  const gone = await ctx.rejectLyrics(v, vs);
  check("rejecting the last match leaves no lyrics, said plainly", !gone.found && store.get("s7").hit === null && store.get("s7").rejected.length === 2);

  // Stricter: the moving line only for lyrics timed to this recording.
  check("lyrics 17 s longer than the song are for another recording", ctx.timedForThisRecording(385, 368) === false);
  check("a few seconds off is still this recording", ctx.timedForThisRecording(212, 209) === true && ctx.timedForThisRecording(205, 210) === true);
  check("a longer ending (Dime Como Te Olvido: 4:52 song, 4:47 lyrics) keeps the moving line", ctx.timedForThisRecording(287, 292.4) === true);
  check("unknown lengths are trusted", ctx.timedForThisRecording(0, 368) === true && ctx.timedForThisRecording(385, NaN) === true);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FAIL crashed " + e.stack); process.exit(1); });
