// Claude spend per agent and per day: the week the owner sees on Telegram.
const test = require("node:test");
const assert = require("node:assert/strict");
const { addDay, dayRange, weekSummary, KEEP_DAYS } = require("../usage-days");

const PRICES = { inPerM: 3, outPerM: 15 };

test("each day adds up, and only the last 45 days are kept", () => {
  let e = {};
  e.days = addDay(e, "2026-12-01", 1000, 100);
  e.days = addDay(e, "2026-12-01", 500, 50);
  assert.deepEqual(e.days["2026-12-01"], { in: 1500, out: 150 });
  for (const d of dayRange("2026-10-01", "2026-12-10")) e.days = addDay(e, d, 1, 1);
  const keys = Object.keys(e.days).sort();
  assert.equal(keys.length, KEEP_DAYS);
  assert.equal(keys.at(-1), "2026-12-10");
  assert.equal(keys[0], "2026-10-27");
});

test("the week is the 7 days before today; agents sorted by cost; totals match the per-day figures", () => {
  const usage = {
    gm: { days: { "2026-12-09": { in: 1e6, out: 1e5 }, "2026-12-03": { in: 2e6, out: 0 }, "2026-12-10": { in: 9e6, out: 0 }, "2026-12-01": { in: 1e6, out: 0 } } },
    sales: { days: { "2026-12-05": { in: 0, out: 1e6 } } },
    other: { days: { "2026-11-29": { in: 1e6, out: 0 } } },   // only the week before
  };
  const agents = [{ id: "gm", name: "المدير" }, { id: "sales", name: "المبيعات" }, { id: "idle", name: "لا شيء" }, { id: "other", name: "أخرى" }];
  const w = weekSummary(usage, agents, "2026-12-10", PRICES);
  assert.deepEqual([w.from, w.to], ["2026-12-03", "2026-12-09"]);       // today (10th) is not finished, the 2nd is outside
  assert.deepEqual(w.rows.map((r) => [r.id, +r.cost.toFixed(2)]), [["sales", 15], ["gm", 10.5], ["other", 0]]);
  assert.equal(+w.total.toFixed(2), 25.5);
  assert.equal(+w.prevTotal.toFixed(2), 6);                            // gm on the 1st + other on the 29th
  const perDay = w.perDay.reduce((s, d) => s + d.cost, 0);
  assert.equal(+perDay.toFixed(6), +w.total.toFixed(6), "per-day figures add up to the week");
  assert.equal(w.perDay.length, 7);
  assert.deepEqual(weekSummary({}, agents, "2026-12-10", PRICES).rows, []);
});
