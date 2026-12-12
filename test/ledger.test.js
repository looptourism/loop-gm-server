// Payments ledger (ledger.js): the running total, the monthly view and the
// checks on each entry. The totals rules are checked on many random ledgers.
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../ledger");

const NOW = new Date("2026-12-12T08:00:00Z");
const entry = (over = {}, now = NOW) => {
  const { entry, errors } = L.normalizeEntry({ title: "رسوم مورد", amount: 100, date: "2026-12-01", ...over }, { now });
  assert.equal(errors, undefined, JSON.stringify(errors));
  return entry;
};

test("fils: amounts round the way a person expects", () => {
  assert.equal(L.toFils(1.005), 101);
  assert.equal(L.toFils("12400"), 1240000);
  assert.equal(L.toFils(0.1) + L.toFils(0.2), L.toFils(0.3));
  assert.equal(L.fromFils(L.toFils(19.99)), 19.99);
  assert.ok(Number.isNaN(L.toFils("abc")));
});

test("an entry is checked and given its saved shape", () => {
  const e = entry({ amount: "1500.50", cat: "mkt", payee: " Meta ", method: "بطاقة", source: "gm" });
  assert.deepEqual([e.amount, e.amountFils, e.cat, e.payee, e.source, e.hasImage], [1500.5, 150050, "mkt", "Meta", "gm", false]);
  assert.match(e.id, /^p\d{13}[0-9a-z]{1,4}$/);
  assert.equal(e.createdAt, NOW.getTime());
  // an unknown category becomes "other"; a missing date is today in the UAE
  const t = L.normalizeEntry({ title: "x", amount: 5, cat: "weird" }, { now: new Date("2026-12-11T21:30:00Z") }).entry;
  assert.deepEqual([t.cat, t.date], ["other", "2026-12-12"]);
});

test("bad entries are refused with a reason", () => {
  const errs = (input) => L.normalizeEntry(input, { now: NOW }).errors || [];
  assert.equal(errs({ amount: 10 }).length, 1);                        // no title
  assert.equal(errs({ title: "x", amount: 0 }).length, 1);
  assert.equal(errs({ title: "x", amount: -5 }).length, 1);
  assert.equal(errs({ title: "x", amount: "ten" }).length, 1);
  assert.equal(errs({ title: "x", amount: 1e9 }).length, 1);            // above 100 million: a typo
  assert.equal(errs({ title: "x", amount: 5, date: "2026-02-30" }).length, 1);
  assert.equal(errs({ title: "x", amount: 5, date: "12/01/2026" }).length, 1);
  assert.equal(L.normalizeEntry({ title: "قديمة", amount: 0 }, { now: NOW, allowZero: true }).errors, undefined);
});

test("editing keeps the id, the time it was made, where it came from and its photo", () => {
  const prev = { ...entry({ source: "scan" }), hasImage: true };
  const later = new Date(NOW.getTime() + 3600000);
  const { entry: e } = L.normalizeEntry({ amount: 250, source: "gm", createdAt: 1 }, { now: later, prev });
  assert.deepEqual([e.id, e.createdAt, e.source, e.hasImage, e.amount, e.title], [prev.id, prev.createdAt, "scan", true, 250, prev.title]);
  assert.equal(e.updatedAt, later.getTime());
});

test("the running total: oldest first, same-day entries in the order they were entered", () => {
  const a = entry({ id: "p1765000000001", date: "2026-11-03", amount: 7850, cat: "lic", createdAt: 3 });
  const b = entry({ id: "p1765000000002", date: "2026-11-20", amount: 1500, cat: "mkt", createdAt: 1 });
  const c = entry({ id: "p1765000000003", date: "2026-11-20", amount: 180, cat: "cloud", createdAt: 2 });
  const d = entry({ id: "p1765000000004", date: "2026-12-02", amount: 12400, cat: "sup", createdAt: 4 });
  const v = L.view([d, c, a, b]);
  assert.deepEqual(v.rows.map((r) => [r.id, r.running]), [
    [a.id, 7850], [b.id, 9350], [c.id, 9530], [d.id, 21930],
  ]);
  assert.deepEqual([v.total, v.closing, v.opening, v.count], [21930, 21930, 0, 4]);
  assert.deepEqual(v.months.map((m) => [m.month, m.total, m.count, m.closing, m.ytd]), [["2026-11", 9530, 3, 9530, 9530], ["2026-12", 12400, 1, 21930, 21930]]);
  assert.deepEqual(v.byCat, { lic: 7850, mkt: 1500, cloud: 180, sup: 12400 });
  assert.deepEqual(L.checkView(v), []);
});

test("a period carries in what was paid before it; a category has its own running total", () => {
  const list = [
    entry({ date: "2025-12-30", amount: 400, cat: "mkt", createdAt: 1 }),
    entry({ date: "2026-01-05", amount: 1000, cat: "sup", createdAt: 2 }),
    entry({ date: "2026-01-10", amount: 300, cat: "mkt", createdAt: 3 }),
    entry({ date: "2026-02-01", amount: 50, cat: "mkt", createdAt: 4 }),
  ];
  const v = L.view(list, { from: "2026-01-06" });
  assert.deepEqual([v.opening, v.total, v.closing, v.count], [1400, 350, 1750, 2]);
  assert.deepEqual(v.rows.map((r) => r.running), [1700, 1750]);
  // year to date counts January 5th, which is before the period
  assert.deepEqual(v.months.map((m) => [m.month, m.ytd]), [["2026-01", 1300], ["2026-02", 1350]]);
  const ads = L.view(list, { from: "2026-01-06", cat: "mkt" });
  assert.deepEqual([ads.opening, ads.total, ads.closing], [400, 350, 750]);
  assert.deepEqual(L.checkView(v), []);
  assert.deepEqual(L.checkView(ads), []);
  const window = L.view(list, { from: "2026-01-01", to: "2026-01-31" });
  assert.deepEqual([window.opening, window.total, window.count], [400, 1300, 2]);
});

test("invariant: on 300 random ledgers every view adds up to the fils", () => {
  let seed = 11; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const day = (i) => L.addDays("2025-01-01", i);
  for (let k = 0; k < 300; k++) {
    const n = Math.floor(rnd() * 40);
    const list = Array.from({ length: n }, (_, i) => entry({
      id: `p${1765000000000 + i}`,
      date: day(Math.floor(rnd() * 700)),
      amount: Math.round(rnd() * 5000000) / 100,
      cat: L.CATS[Math.floor(rnd() * L.CATS.length)],
      createdAt: Math.floor(rnd() * 1000),
    }));
    const allFils = list.reduce((s, e) => s + L.toFils(e.amount), 0);
    const from = rnd() < 0.5 ? null : day(Math.floor(rnd() * 700));
    const to = rnd() < 0.7 ? null : day(Math.floor(rnd() * 700));
    const cat = rnd() < 0.6 ? null : L.CATS[Math.floor(rnd() * L.CATS.length)];
    const v = L.view(list, { from, to, cat });
    assert.deepEqual(L.checkView(v), [], `case ${k}`);
    // the whole ledger: entries add up to the final running total
    const whole = L.view(list);
    assert.equal(whole.closingFils, allFils, `case ${k} whole`);
    assert.equal(whole.rows.length ? whole.rows[whole.rows.length - 1].runningFils : 0, allFils, `case ${k} last running`);
    // the categories, viewed one by one, add up to the whole
    assert.equal(L.CATS.reduce((s, c) => s + L.view(list, { cat: c }).totalFils, 0), allFils, `case ${k} cats`);
    // order of input doesn't matter
    assert.deepEqual(L.view(list.slice().reverse(), { from, to, cat }).rows.map((r) => r.runningFils), v.rows.map((r) => r.runningFils), `case ${k} order`);
    // year to date in the last month of each year = that year's total
    for (const m of whole.months) {
      const yearTotal = list.filter((e) => e.date.slice(0, 7) <= m.month && e.date.slice(0, 4) === m.month.slice(0, 4)).reduce((s, e) => s + L.toFils(e.amount), 0);
      assert.equal(m.ytdFils, yearTotal, `case ${k} ytd ${m.month}`);
    }
  }
});

test("periods match the console's old filter, and the GM's ranges are real months", () => {
  assert.equal(L.periodFrom("1m", "2026-12-12"), "2026-11-11");
  assert.equal(L.periodFrom("all", "2026-12-12"), null);
  assert.deepEqual(L.rangeFor("this_month", "2026-12-12"), { from: "2026-12-01", to: "2026-12-12" });
  assert.deepEqual(L.rangeFor("last_month", "2026-01-15"), { from: "2025-12-01", to: "2025-12-31" });
  assert.deepEqual(L.rangeFor("last_month", "2026-03-31"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(L.rangeFor("this_year", "2026-12-12"), { from: "2026-01-01", to: "2026-12-12" });
  assert.deepEqual(L.rangeFor("custom", "2026-12-12", { from: "2026-02-30", to: "2026-03-01" }), { from: null, to: "2026-03-01" });
});

test("the GM's summary quotes the computed numbers", () => {
  const list = [entry({ amount: 1500, cat: "mkt", date: "2026-12-02" }), entry({ amount: 7850, cat: "lic", date: "2026-12-05", createdAt: NOW.getTime() + 1 })];
  const text = L.summaryText(list, L.rangeFor("this_month", "2026-12-12"));
  assert.match(text, /إجمالي الفترة: 9,350 د\.إ عبر 2 دفعات/);
  assert.match(text, /تراخيص 7,850، إعلانات 1,500/);
  assert.match(L.listText(list, { limit: 1 }), /الرصيد بعدها 9,350/);
  assert.match(L.summaryText([], {}), /لا توجد دفعات/);
});

test("old entries without fils or with odd dates still add up", () => {
  const v = L.view([{ id: "p1", title: "a", amount: 0.1, date: "2026-01-01", cat: "sup" }, { id: "p2", title: "b", amount: 0.2, date: "2026-01-01", cat: "sup" }, { id: "p3", title: "c", amount: 5, cat: "sup" }]);
  assert.equal(v.totalFils, 530);
  assert.deepEqual(L.checkView(v), []);
});
