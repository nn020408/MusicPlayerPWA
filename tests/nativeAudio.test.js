// The native player stand-in (js/player/nativeAudioElement.js): after a seek,
// a position report from before the jump must not pull the position back.
const vm = require("vm");
const { flat } = require("./helpers/flatten");
process.chdir(require("path").join(__dirname, ".."));

let bad = 0;
const check = (n, c, x = "") => { if (!c) bad++; console.log((c ? "PASS " : "FAIL ") + n + " " + x); };

const listeners = {};
const seeks = [];
const plugin = {
  addListener: (name, fn) => { listeners[name] = fn; },
  seekTo: (o) => { seeks.push(o.positionMs); return Promise.resolve(); },
};
let now = 1000000;
const FakeDate = { now: () => now };
const ctx = { console, EventTarget, Event, Promise, Math, isFinite, NaN, Date: FakeDate, plugin };
vm.createContext(ctx);
vm.runInContext(flat("js/player/nativeAudioElement.js") + "\nthis.el = new NativeAudioElement(plugin);", ctx);
const el = ctx.el;
const report = (s) => listeners.positionUpdate({ positionMs: s * 1000, durationMs: 240000 });

report(30);
check("takes normal reports", el.currentTime === 30);
el.currentTime = 150;
check("seek goes to the player", seeks[0] === 150000);
report(30.4);
check("an old report right after the seek is ignored", el.currentTime === 150, String(el.currentTime));
now += 400;
report(150.3);
check("the report from after the seek is taken", el.currentTime === 150.3);
now += 2000;
report(20);
check("after a second, any report counts again", el.currentTime === 20);
el.currentTime = 100;
el.src = "next-song";
report(0.2);
check("a new song clears the guard", el.currentTime === 0.2, String(el.currentTime));

process.exit(bad ? 1 : 0);
