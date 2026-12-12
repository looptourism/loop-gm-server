// Where the ledger is kept (ledger-store.js), against an in-memory fake of
// Upstash's REST API, and in local-file mode.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLedgerStore, parseDataUrl } = require("../ledger-store");

function fakeUpstash({ token = "tok" } = {}) {
  const kv = new Map(); const hashes = new Map();
  const calls = [];
  let failNext = 0;
  const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
  const fetchFn = async (url, opts = {}) => {
    if (failNext > 0) { failNext--; throw new Error("network down"); }
    if ((opts.headers || {}).Authorization !== `Bearer ${token}`) return reply(401, { error: "WRONGPASS" });
    const [cmd, key, ...rest] = JSON.parse(opts.body);
    calls.push(cmd);
    const h = hashes.get(key) || new Map();
    switch (cmd) {
      case "HSET": h.set(rest[0], rest[1]); hashes.set(key, h); return reply(200, { result: 1 });
      case "HGETALL": return reply(200, { result: [...h].flat() });
      case "HDEL": h.delete(rest[0]); return reply(200, { result: 1 });
      case "SET": if (rest[1] === "NX" && kv.has(key)) return reply(200, { result: null }); kv.set(key, rest[0]); return reply(200, { result: "OK" });
      case "GET": return reply(200, { result: kv.has(key) ? kv.get(key) : null });
      case "DEL": kv.delete(key); return reply(200, { result: 1 });
      default: return reply(400, { error: `unknown ${cmd}` });
    }
  };
  return { fetchFn, kv, hashes, calls, fail: (n) => { failNext = n; } };
}

const e = (id, amount) => ({ id, title: "x", amount, amountFils: amount * 100, date: "2026-12-01", cat: "sup" });

test("Upstash: one hash field per entry; saving one entry leaves the others alone", async () => {
  const up = fakeUpstash();
  const st = createLedgerStore({ url: "https://fake.upstash.io/", token: "tok", fetchFn: up.fetchFn });
  assert.equal(st.remote, true);
  await st.put(e("p1", 10));
  await st.put(e("p2", 20));
  await st.put({ ...e("p1", 15) });
  const all = await st.load();
  assert.deepEqual(all.map((x) => [x.id, x.amount]).sort(), [["p1", 15], ["p2", 20]]);
  assert.ok(!up.calls.includes("SET"), "entries never go through a whole-record SET");
  await st.remove("p1");
  assert.deepEqual((await st.load()).map((x) => x.id), ["p2"]);
});

test("Upstash: photos live in their own keys; the backup is written once and never replaced", async () => {
  const up = fakeUpstash();
  const st = createLedgerStore({ url: "https://fake.upstash.io", token: "tok", fetchFn: up.fetchFn });
  await st.putImage("p9", "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(await st.getImage("p9"), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(up.kv.has("loop-gm-ledger:img:p9"), true);
  await st.backupOnce("backup-key", "first");
  await st.backupOnce("backup-key", "second");
  assert.equal(up.kv.get("backup-key"), "first");
  await st.removeImage("p9");
  assert.equal(await st.getImage("p9"), null);
});

test("Upstash: a failure is reported, never taken for an empty ledger", async () => {
  const up = fakeUpstash();
  const st = createLedgerStore({ url: "https://fake.upstash.io", token: "tok", fetchFn: up.fetchFn });
  await st.put(e("p1", 10));
  up.fail(1);
  await assert.rejects(st.load(), /network down/);
  up.fail(1);
  await assert.rejects(st.put(e("p2", 5)), /network down/);
  const bad = createLedgerStore({ url: "https://fake.upstash.io", token: "wrong", fetchFn: up.fetchFn });
  await assert.rejects(bad.load(), /WRONGPASS/);
  assert.deepEqual((await st.load()).map((x) => x.id), ["p1"]);
});

test("local file mode keeps entries and photos across restarts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
  const file = path.join(dir, "ledger.json");
  const a = createLedgerStore({ file });
  assert.equal(a.remote, false);
  await a.put(e("p1", 10));
  await a.putImage("p1", "data:image/jpeg;base64,/9j/");
  const b = createLedgerStore({ file });
  assert.deepEqual((await b.load()).map((x) => x.id), ["p1"]);
  assert.equal(await b.getImage("p1"), "data:image/jpeg;base64,/9j/");
  await b.remove("p1");
  assert.deepEqual(await createLedgerStore({ file }).load(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only real image or PDF data URLs are accepted as invoice photos", () => {
  assert.equal(parseDataUrl("data:image/jpg;base64,AAAA").type, "image/jpeg");
  assert.equal(parseDataUrl("data:application/pdf;base64,JVBERi0=").type, "application/pdf");
  assert.equal(parseDataUrl("data:text/html;base64,PHNjcmlwdD4="), null);
  assert.equal(parseDataUrl("https://example.com/x.png"), null);
});
