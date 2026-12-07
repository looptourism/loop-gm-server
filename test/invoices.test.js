// Customer invoices (GM tool create_invoice): checks and arithmetic in plain code.
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildInvoice, INVOICE_TOOL } = require("../invoices");

const NOW = new Date("2026-12-07T11:00:00Z");
const base = (extra = {}) => ({ customer: { name: "شركة الأفق" }, items: [{ description: "تذاكر سباق الفورمولا 1 — يوم الأحد", qty: 2, unitPrice: 1250 }], ...extra });

test("the owner's invoice: number 0002, Loop's TRN, VAT 5% on top", () => {
  const { invoice, errors } = buildInvoice(base({ number: "0002", companyTrn: "104827648700001" }), { now: NOW });
  assert.equal(errors, undefined);
  assert.deepEqual([invoice.number, invoice.date, invoice.title, invoice.titleEn, invoice.company.trn], ["0002", "2026-12-07", "فاتورة ضريبية", "Tax Invoice", "104827648700001"]);
  assert.deepEqual([invoice.subtotal, invoice.vat, invoice.total, invoice.currency], [2500, 125, 2625, "AED"]);
  assert.deepEqual(invoice.items, [{ description: "تذاكر سباق الفورمولا 1 — يوم الأحد", qty: 2, unitPrice: 1250, amount: 2500, net: 2500, vat: 125, gross: 2625 }]);
  assert.match(invoice.id, /^[0-9a-f]{24}$/);
});

test("prices that already include VAT are split, not taxed twice; no TRN means a plain invoice", () => {
  const { invoice } = buildInvoice(base({ pricesIncludeVat: true, items: [{ description: "باقة عمرة", unitPrice: 2999 }] }), { now: NOW });
  assert.deepEqual([invoice.total, invoice.vat, invoice.subtotal], [2999, 142.81, 2856.19]);
  assert.deepEqual([invoice.title, invoice.company.trn], ["فاتورة", ""]);
  const zero = buildInvoice(base({ vatRate: 0, companyTrn: "104827648700001" }), { now: NOW }).invoice;
  assert.deepEqual([zero.vat, zero.total, zero.title], [0, 2500, "فاتورة"]);
});

test("invariant: subtotal + VAT = total, to the fils, and lines add up, for many awkward prices", () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let k = 0; k < 500; k++) {
    const items = Array.from({ length: 1 + Math.floor(rnd() * 5) }, (_, i) => ({ description: `بند ${i}`, qty: 1 + Math.floor(rnd() * 4), unitPrice: Math.round(rnd() * 999999) / 100 }));
    const { invoice } = buildInvoice({ customer: { name: "x" }, items, vatRate: [0, 5, 5, 15][k % 4], pricesIncludeVat: k % 3 === 0 }, { now: NOW, nextSeq: k + 1 });
    const f = (n) => Math.round(n * 100);
    assert.equal(f(invoice.subtotal) + f(invoice.vat), f(invoice.total), `case ${k}`);
    const lines = invoice.items.reduce((s, l) => s + f(l.amount), 0);
    assert.equal(invoice.pricesIncludeVat ? f(invoice.total) : f(invoice.subtotal), lines, `case ${k}`);
    assert.ok(invoice.vat >= 0);
    // each line: net + VAT = gross, and the lines add up to the invoice
    for (const l of invoice.items) assert.equal(f(l.net) + f(l.vat), f(l.gross), `case ${k} line`);
    assert.equal(invoice.items.reduce((s, l) => s + f(l.vat), 0), f(invoice.vat), `case ${k} vat`);
    assert.equal(invoice.items.reduce((s, l) => s + f(l.gross), 0), f(invoice.total), `case ${k} total`);
  }
});

test("missing or wrong fields are refused with a clear Arabic reason", () => {
  const e = (input, ctx = {}) => buildInvoice(input, { now: NOW, ...ctx }).errors || [];
  assert.match(e({ items: [{ description: "x", unitPrice: 1 }] }).join(), /اسم العميل مطلوب/);
  assert.match(e(base({ items: [] })).join(), /بند واحد على الأقل/);
  assert.match(e(base({ items: [{ description: "", unitPrice: "abc" }] })).join(), /الوصف مطلوب.*السعر لازم يكون رقم/);
  assert.match(e(base({ companyTrn: "12345" })).join(), /الرقم الضريبي للشركة لازم يكون 15 رقم/);
  assert.match(e(base({ customer: { name: "x", trn: "1" } })).join(), /الرقم الضريبي للعميل/);
  assert.match(e(base({ date: "7/12/2026" })).join(), /YYYY-MM-DD/);
  assert.match(e(base({ number: "0002" }), { existingNumbers: ["0002"] }).join(), /0002 مستخدم/);
  assert.deepEqual(e(base({ number: "0002", replace: true }), { existingNumbers: ["0002"] }), []);
});

test("numbers continue on their own; the saved company TRN is used when none is given", () => {
  const { invoice } = buildInvoice(base(), { now: NOW, nextSeq: 3, company: { trn: "104827648700001" } });
  assert.deepEqual([invoice.number, invoice.company.trn, invoice.company.name], ["0003", "104827648700001", "Loop Travel & Tourism"]);
  assert.deepEqual(INVOICE_TOOL.input_schema.required, ["customer", "items"]);
  const withBank = buildInvoice(base({ company: { iban: " AE070331234567890123456 ", address: "أبوظبي", bankName: "" } }), { now: NOW, company: { trn: "104827648700001", email: "info@loop.ae" } }).invoice.company;
  assert.deepEqual([withBank.iban, withBank.address, withBank.email, withBank.bankName, withBank.trn], ["AE070331234567890123456", "أبوظبي", "info@loop.ae", "Abu Dhabi Islamic Bank (ADIB)", "104827648700001"]);
  // the owner's own details (2026-12-07) are there with nothing saved yet
  const fresh = buildInvoice(base(), { now: NOW }).invoice.company;
  assert.deepEqual([fresh.email, fresh.bankName, fresh.iban], ["looptourism@outlook.com", "Abu Dhabi Islamic Bank (ADIB)", "AE720500000000019394119"]);
});
