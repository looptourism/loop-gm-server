// ---------------------------------------------------------------------------
// Claude spend per agent and per day (Dubai days), kept for 45 days so the
// owner can see a week at a time — not only today and this month. Plain code.
// ---------------------------------------------------------------------------
const KEEP_DAYS = 45;

// entry: one agent's usage record; adds today's tokens to its per-day history.
function addDay(entry, day, tokensIn, tokensOut) {
  const days = { ...(entry.days || {}) };
  const d = days[day] || { in: 0, out: 0 };
  days[day] = { in: d.in + tokensIn, out: d.out + tokensOut };
  const keys = Object.keys(days).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete days[k];
  return days;
}

// The YYYY-MM-DD days from `from` to `to`, both included.
function dayRange(from, to) {
  const out = [];
  for (let t = Date.parse(from + "T00:00:00Z"); t <= Date.parse(to + "T00:00:00Z"); t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}
const shift = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);

// The 7 days that end yesterday, compared with the 7 before them.
// agents: [{ id, name }]; usage: { id: { days } }; prices in $ per million tokens.
function weekSummary(usage, agents, today, { inPerM, outPerM }) {
  const cost = (t) => (t.in * inPerM + t.out * outPerM) / 1e6;
  const sum = (id, days) => days.reduce((a, d) => { const x = usage[id]?.days?.[d]; return x ? { in: a.in + x.in, out: a.out + x.out } : a; }, { in: 0, out: 0 });
  const week = dayRange(shift(today, -7), shift(today, -1));
  const prev = dayRange(shift(today, -14), shift(today, -8));
  const rows = agents.map((a) => {
    const w = sum(a.id, week), p = sum(a.id, prev);
    return { id: a.id, name: a.name, tokens: w.in + w.out, cost: cost(w), prevCost: cost(p) };
  }).filter((r) => r.tokens > 0 || r.prevCost > 0).sort((x, y) => y.cost - x.cost);
  const perDay = week.map((d) => ({ day: d, cost: agents.reduce((s, a) => s + cost(sum(a.id, [d])), 0) }));
  return {
    from: week[0], to: week[6], rows, perDay,
    total: rows.reduce((s, r) => s + r.cost, 0),
    prevTotal: rows.reduce((s, r) => s + r.prevCost, 0),
  };
}

module.exports = { addDay, dayRange, weekSummary, KEEP_DAYS };
