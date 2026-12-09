// Where a cover comes from (data/covers.js): the phone's own cover store inside
// the Android app, OneDrive's thumbnail on the web version.
const vm = require("vm");
const { flat } = require("./helpers/flatten");
process.chdir(require("path").join(__dirname, ".."));

let bad = 0;
const check = (n, c, x = "") => { if (!c) bad++; console.log((c ? "PASS " : "FAIL ") + n + " " + x); };

function load(plugin) {
  const asked = [];
  const ctx = {
    isNative: () => !!plugin,
    window: { Capacitor: { Plugins: { NativePlayer: plugin }, convertFileSrc: (p) => "https://localhost/_capacitor_file_" + p } },
    getThumbnailUrl: async (id) => { asked.push(id); return "https://onedrive.test/" + id; },
  };
  vm.createContext(ctx);
  vm.runInContext(flat("js/data/covers.js"), ctx);
  return { run: (c) => vm.runInContext(c, ctx), asked };
}

(async () => {
  const forgotten = [];
  const answers = { a: { path: "/covers/a.jpg", size: 10 }, plain: { none: true }, offline: {} };
  const phone = load({
    getCover: async ({ itemId }) => { if (itemId === "broken") throw new Error("x"); return answers[itemId]; },
    forgetCovers: async ({ itemIds }) => { forgotten.push(...itemIds); },
  });
  const a = await phone.run("storedCover('a', { now: true })");
  check("phone: a kept cover is shown from the phone", a.url === "https://localhost/_capacitor_file_/covers/a.jpg?s=10" && phone.run(`isPhoneCover("${a.url}")`), a.url);
  answers.a.size = 12;
  check("phone: a replaced cover gets a new link", (await phone.run("storedCover('a')")).url !== a.url);
  check("phone: 'no picture inside' is told apart from 'couldn't check'", (await phone.run("storedCover('plain')")).none === true && !(await phone.run("storedCover('offline')")).none);
  check("phone: trouble never throws", Object.keys(await phone.run("storedCover('broken')")).length === 0);
  check("phone: OneDrive's thumbnails aren't asked for", (await phone.run("coverUrlFor('plain')")) === null && phone.asked.length === 0);
  phone.run("forgetCovers([]); forgetCovers(['a'])");
  check("phone: edited songs' covers are forgotten", forgotten.join() === "a");

  const web = load(null);
  check("web: OneDrive's thumbnail, as before", !web.run("hasCoverStore()") && (await web.run("coverUrlFor('a')")) === "https://onedrive.test/a");
  web.run("forgetCovers(['a'])");
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FAIL crashed " + e.stack); process.exit(1); });
