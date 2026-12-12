// ---------------------------------------------------------------------------
// Payments ledger (سجل المدفوعات) — plain code, no Claude call, no I/O.
//
// One module for the server, the GM's ledger tools and the console page
// (served as /assets/ledger.js), so all three show the same numbers.
//
// Money is added up in fils (integers). The running total is never stored:
// it is worked out from the entries every time, so it can't drift from them.
// The rules every view keeps (checked in test/ledger.test.js):
//   opening + the entries in the view = closing
//   each entry's running total = the one before it + its amount
//   the months add up to the view's total, and so do the categories
// ---------------------------------------------------------------------------
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Ledger = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const CATS = ["sup", "lic", "mkt", "cloud", "other"];
  const CAT_LABELS = { sup: "رسوم موردين", lic: "تراخيص", mkt: "إعلانات", cloud: "اشتراكات", other: "أخرى" };
  // Where an entry came from: typed in, read from an invoice photo, proposed
  // by the GM, made from an approved Telegram request, a recurring payment,
  // or carried over from the old store.
  const SOURCES = ["manual", "scan", "gm", "approval", "recurring", "import"];
  const SOURCE_LABELS = { manual: "إدخال يدوي", scan: "صورة فاتورة", gm: "المدير العام", approval: "طلب موافقة", recurring: "دفعة دورية", import: "سجل سابق" };
  const MAX_FILS = 100000000 * 100; // 100 million dirhams: anything above is a typo
  const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const TEXT_LIMITS = { title: 200, payee: 200, method: 60, invoice: 80, notes: 2000 };

  // 1.005 * 100 is 100.49999… in floating point; rounding a 12-digit
  // representation first gives 101 fils, as a person would expect.
  function toFils(aed) {
    const n = Number(aed);
    if (!Number.isFinite(n)) return NaN;
    return Math.round(Number((n * 100).toPrecision(12)));
  }
  const fromFils = (f) => Math.round(f) / 100;

  function validDate(s) {
    const m = DATE_RE.exec(String(s || ""));
    if (!m) return false;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
  }

  function addDays(iso, days) {
    const d = new Date(iso + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  // Today's date in the UAE, YYYY-MM-DD.
  function todayUAE(now = new Date()) {
    return new Date(now.getTime() + 4 * 3600000).toISOString().slice(0, 10);
  }

  const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

  function newId(now) {
    return "p" + now.getTime() + Math.random().toString(36).slice(2, 6);
  }

  // Checks one entry and puts it in its saved shape.
  // input: { title, amount, date?, cat?, payee?, method?, invoice?, notes?, bookingId?,
  //          source?, approvalId?, recurringId? }
  // prev: the saved entry when editing (keeps its id, createdAt, source and image).
  // → { entry } or { errors: [Arabic sentences] }
  // allowZero: only for carrying over old entries, which may hold a 0 amount.
  function normalizeEntry(input = {}, { now = new Date(), prev = null, allowZero = false } = {}) {
    const errors = [];
    const merged = { ...(prev || {}), ...(input || {}) };
    const title = str(merged.title, TEXT_LIMITS.title);
    if (!title) errors.push("وصف الدفعة مطلوب.");
    const amountFils = toFils(merged.amount);
    if (!Number.isFinite(amountFils) || amountFils < 0 || (amountFils === 0 && !allowZero)) errors.push("المبلغ لازم يكون رقم أكبر من صفر.");
    else if (amountFils > MAX_FILS) errors.push("المبلغ كبير جدًا — تأكد منه.");
    const date = merged.date ? String(merged.date).slice(0, 10) : todayUAE(now);
    if (!validDate(date)) errors.push("تاريخ الدفع لازم يكون بصيغة YYYY-MM-DD.");
    if (errors.length) return { errors };

    const cat = CATS.includes(merged.cat) ? merged.cat : "other";
    const source = SOURCES.includes(prev?.source) ? prev.source : SOURCES.includes(merged.source) ? merged.source : "manual";
    const createdAt = Number(prev?.createdAt) || Number(merged.createdAt) || idTime(prev?.id || merged.id) || now.getTime();
    const entry = {
      id: prev?.id || (typeof merged.id === "string" && /^p[0-9a-z]{6,40}$/.test(merged.id) ? merged.id : newId(now)),
      date,
      title,
      payee: str(merged.payee, TEXT_LIMITS.payee),
      cat,
      amount: fromFils(amountFils),
      amountFils,
      method: str(merged.method, TEXT_LIMITS.method),
      invoice: str(merged.invoice, TEXT_LIMITS.invoice),
      notes: str(merged.notes, TEXT_LIMITS.notes),
      bookingId: merged.bookingId ? String(merged.bookingId) : null,
      source,
      approvalId: merged.approvalId ? String(merged.approvalId) : null,
      recurringId: merged.recurringId ? String(merged.recurringId) : null,
      hasImage: !!(prev ? prev.hasImage : merged.hasImage),
      createdAt,
      updatedAt: now.getTime(),
    };
    return { entry };
  }

  // Old ids were "p" + Date.now(): the time an entry was made, for ordering.
  function idTime(id) {
    const m = /^p(\d{13})/.exec(String(id || ""));
    return m ? Number(m[1]) : 0;
  }

  const filsOf = (e) => (Number.isInteger(e.amountFils) ? e.amountFils : toFils(e.amount) || 0);

  // Oldest first: by payment date, then by when it was entered, then by id.
  function compareChrono(a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const ta = Number(a.createdAt) || idTime(a.id), tb = Number(b.createdAt) || idTime(b.id);
    if (ta !== tb) return ta - tb;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  }

  // The first date of a period the console offers, matching its old filter
  // (an entry within the last 31 / 92 / 366 days).
  function periodFrom(period, today) {
    const days = { "1m": 31, "3m": 92, "1y": 366 }[period];
    return days ? addDays(today, -days) : null;
  }

  // A view of the ledger: optionally one category, optionally between two
  // dates (inclusive). Entries before `from` aren't listed; they make up the
  // opening amount, so the running totals carry on from the whole history.
  // → { opening, total, closing, count, byCat, rows: [entry + running], months: [...] }
  //   every amount twice: in fils (…Fils) and in dirhams.
  function view(entries, { from = null, to = null, cat = null } = {}) {
    const all = (entries || [])
      .filter((e) => e && (!cat || cat === "all" || e.cat === cat))
      .map((e) => (typeof e.date === "string" ? e : { ...e, date: String(e.date || "") }))
      .sort(compareChrono);
    let openingFils = 0;
    let running = 0;
    const rows = [];
    for (const e of all) {
      const f = filsOf(e);
      if (from && e.date < from) { openingFils += f; running += f; continue; }
      if (to && e.date > to) continue;
      running += f;
      rows.push({ ...e, amountFils: f, runningFils: running, running: fromFils(running) });
    }
    const totalFils = rows.reduce((s, r) => s + r.amountFils, 0);
    const byCatFils = {};
    for (const r of rows) byCatFils[r.cat] = (byCatFils[r.cat] || 0) + r.amountFils;

    const monthMap = new Map();
    for (const r of rows) {
      const key = r.date.slice(0, 7);
      let m = monthMap.get(key);
      if (!m) { m = { month: key, totalFils: 0, count: 0, byCatFils: {}, closingFils: 0, ytdFils: 0 }; monthMap.set(key, m); }
      m.totalFils += r.amountFils;
      m.count += 1;
      m.byCatFils[r.cat] = (m.byCatFils[r.cat] || 0) + r.amountFils;
      m.closingFils = r.runningFils;
    }
    // Year to date: every entry of that calendar year up to the month's end,
    // including those before `from`.
    for (const m of monthMap.values()) {
      const year = m.month.slice(0, 4);
      m.ytdFils = all.filter((e) => e.date.slice(0, 4) === year && e.date.slice(0, 7) <= m.month).reduce((s, e) => s + filsOf(e), 0);
    }
    const months = [...monthMap.values()].map((m) => ({
      ...m,
      total: fromFils(m.totalFils),
      closing: fromFils(m.closingFils),
      ytd: fromFils(m.ytdFils),
      byCat: Object.fromEntries(Object.entries(m.byCatFils).map(([k, v]) => [k, fromFils(v)])),
    }));
    const closingFils = openingFils + totalFils;
    return {
      from, to, cat: cat && cat !== "all" ? cat : null,
      openingFils, totalFils, closingFils,
      opening: fromFils(openingFils), total: fromFils(totalFils), closing: fromFils(closingFils),
      count: rows.length,
      byCatFils,
      byCat: Object.fromEntries(Object.entries(byCatFils).map(([k, v]) => [k, fromFils(v)])),
      rows,
      months,
    };
  }

  // Every rule a view must keep; returns the broken ones (empty = all good).
  function checkView(v) {
    const problems = [];
    let prev = v.openingFils;
    for (const r of v.rows) {
      if (r.runningFils !== prev + r.amountFils) problems.push(`running total breaks at ${r.id}`);
      prev = r.runningFils;
    }
    if (v.rows.length && prev !== v.closingFils) problems.push("last running total is not the closing amount");
    if (v.openingFils + v.totalFils !== v.closingFils) problems.push("opening + total is not closing");
    if (v.months.reduce((s, m) => s + m.totalFils, 0) !== v.totalFils) problems.push("months don't add up to the total");
    if (Object.values(v.byCatFils).reduce((s, x) => s + x, 0) !== v.totalFils) problems.push("categories don't add up to the total");
    if (v.months.reduce((s, m) => s + m.count, 0) !== v.count) problems.push("month counts don't add up");
    return problems;
  }

  // Date ranges the GM's tools understand.
  function rangeFor(period, today, { from, to } = {}) {
    const [y, m] = today.split("-").map(Number);
    const monthStart = (yy, mm) => `${yy}-${String(mm).padStart(2, "0")}-01`;
    const monthEnd = (yy, mm) => addDays(mm === 12 ? monthStart(yy + 1, 1) : monthStart(yy, mm + 1), -1);
    switch (period) {
      case "this_month": return { from: monthStart(y, m), to: today };
      case "last_month": { const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1; return { from: monthStart(py, pm), to: monthEnd(py, pm) }; }
      case "this_year": return { from: `${y}-01-01`, to: today };
      case "custom": return { from: validDate(from) ? from : null, to: validDate(to) ? to : null };
      default: return { from: null, to: null };
    }
  }

  const n = (aed) => aed.toLocaleString("en-US", { maximumFractionDigits: 2 });

  // A short Arabic summary for the GM and the accounting department:
  // the real recorded figures, worked out here rather than by the model.
  function summaryText(entries, { from = null, to = null, cat = null } = {}) {
    const v = view(entries, { from, to, cat });
    const span = from || to ? `من ${from || "البداية"} إلى ${to || "اليوم"}` : "كل الفترات";
    const lines = [`سجل المدفوعات (${span}${v.cat ? ` — فئة ${CAT_LABELS[v.cat]}` : ""}):`];
    lines.push(`- إجمالي الفترة: ${n(v.total)} د.إ عبر ${v.count} ${v.count === 1 ? "دفعة" : "دفعات"}.`);
    if (from) lines.push(`- المُرحّل من قبل الفترة: ${n(v.opening)} د.إ، والرصيد التراكمي في آخرها: ${n(v.closing)} د.إ.`);
    else lines.push(`- الرصيد التراكمي: ${n(v.closing)} د.إ.`);
    const cats = Object.entries(v.byCat).sort((a, b) => b[1] - a[1]);
    if (cats.length) lines.push(`- حسب الفئة: ${cats.map(([k, x]) => `${CAT_LABELS[k] || k} ${n(x)}`).join("، ")}.`);
    if (v.months.length > 1) lines.push(`- حسب الشهر: ${v.months.map((m) => `${m.month}: ${n(m.total)}`).join("، ")}.`);
    if (!v.count) lines.push("- لا توجد دفعات مسجّلة في هذه الفترة.");
    return lines.join("\n");
  }

  function listText(entries, { from = null, to = null, cat = null, limit = 15 } = {}) {
    const v = view(entries, { from, to, cat });
    const rows = v.rows.slice(-Math.max(1, Math.min(50, limit || 15))).reverse();
    if (!rows.length) return "لا توجد دفعات مسجّلة بهذه الشروط.";
    return rows.map((r) => `- ${r.date} | ${r.title}${r.payee ? ` (${r.payee})` : ""} | ${CAT_LABELS[r.cat] || r.cat} | ${n(r.amount)} د.إ | الرصيد بعدها ${n(r.running)} د.إ`).join("\n");
  }

  return {
    CATS, CAT_LABELS, SOURCES, SOURCE_LABELS,
    toFils, fromFils, validDate, addDays, todayUAE,
    normalizeEntry, compareChrono, periodFrom, rangeFor,
    view, checkView, summaryText, listText,
  };
});
