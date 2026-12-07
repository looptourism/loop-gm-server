// ---------------------------------------------------------------------------
// Customer invoices the GM writes (tool create_invoice). Plain code: it checks
// the fields and does the arithmetic in fils (integers), so the totals always
// add up. The invoice is drawn and turned into a PDF on the owner's phone by
// public/invoice.html — no PDF library on the server.
// ---------------------------------------------------------------------------
const crypto = require("crypto");

const DEFAULT_COMPANY = {
  name: "Loop Travel & Tourism",
  nameAr: "لوب للسفر والسياحة",
  country: "الإمارات العربية المتحدة",
  phone: "+971 54 544 4003",
  email: "looptourism@outlook.com",
  bankName: "Abu Dhabi Islamic Bank (ADIB)",
  iban: "AE720500000000019394119",   // owner, 2026-12-07 (checksum verified)
};

const fils = (aed) => Math.round(Number(aed) * 100);
const aed = (f) => Math.round(f) / 100;
const TRN_RE = /^\d{15}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// input: { number?, date?, customer: { name, phone?, email?, trn? }, items: [{ description, qty?, unitPrice }],
//          vatRate? (default 5), pricesIncludeVat? (default false), currency? (AED), notes?, companyTrn? }
// → { invoice } or { errors: [Arabic sentences] }
function buildInvoice(input = {}, { company = {}, existingNumbers = [], nextSeq = 1, now = new Date() } = {}) {
  const errors = [];
  const customer = input.customer || {};
  const custName = String(customer.name || "").trim();
  if (!custName) errors.push("اسم العميل مطلوب.");
  const custTrn = String(customer.trn || "").replace(/\s/g, "");
  if (custTrn && !TRN_RE.test(custTrn)) errors.push("الرقم الضريبي للعميل لازم يكون 15 رقم.");
  const companyTrn = String(input.companyTrn || company.trn || "").replace(/\s/g, "");
  if (companyTrn && !TRN_RE.test(companyTrn)) errors.push("الرقم الضريبي للشركة لازم يكون 15 رقم.");

  const items = Array.isArray(input.items) ? input.items : [];
  if (!items.length) errors.push("لازم بند واحد على الأقل (الوصف والسعر).");
  const lines = items.map((it, i) => {
    const description = String(it?.description || "").trim();
    const qty = it?.qty === undefined || it?.qty === null || it?.qty === "" ? 1 : Number(it.qty);
    const unit = Number(it?.unitPrice);
    if (!description) errors.push(`البند ${i + 1}: الوصف مطلوب.`);
    if (!(qty > 0) || !Number.isFinite(qty)) errors.push(`البند ${i + 1}: الكمية لازم تكون رقم أكبر من صفر.`);
    if (!Number.isFinite(unit) || unit < 0) errors.push(`البند ${i + 1}: السعر لازم يكون رقم.`);
    return { description, qty, unitFils: fils(unit), amountFils: Math.round(qty * fils(unit)) };
  });

  const vatRate = input.vatRate === undefined || input.vatRate === null || input.vatRate === "" ? 5 : Number(input.vatRate);
  if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) errors.push("نسبة الضريبة لازم تكون بين 0 و 100.");
  const date = input.date ? String(input.date) : now.toISOString().slice(0, 10);
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) errors.push("التاريخ لازم يكون بصيغة YYYY-MM-DD.");

  let number = String(input.number ?? "").trim();
  if (!number) number = String(nextSeq).padStart(4, "0");
  if (!input.replace && existingNumbers.includes(number)) errors.push(`رقم الفاتورة ${number} مستخدم في فاتورة سابقة. اختر رقم ثاني، أو اطلب استبدال الفاتورة السابقة.`);
  if (errors.length) return { errors };

  // VAT per line (a tax invoice shows it per line), in fils, and the invoice
  // totals are the sums of the lines — so net + VAT = gross on every line and
  // subtotal + VAT = total exactly.
  const inclusive = input.pricesIncludeVat === true;
  for (const l of lines) {
    l.vatFils = inclusive ? Math.round((l.amountFils * vatRate) / (100 + vatRate)) : Math.round((l.amountFils * vatRate) / 100);
    l.netFils = inclusive ? l.amountFils - l.vatFils : l.amountFils;
    l.grossFils = l.netFils + l.vatFils;
  }
  const subtotalFils = lines.reduce((s, l) => s + l.netFils, 0);
  const vatFils = lines.reduce((s, l) => s + l.vatFils, 0);
  const totalFils = subtotalFils + vatFils;

  const details = {};
  for (const k of ["address", "email", "website", "bankName", "accountName", "iban"]) {
    const v = String(input.company?.[k] ?? "").trim();
    if (v) details[k] = v;
  }
  const co = { ...DEFAULT_COMPANY, ...company, ...details, trn: companyTrn || "" };
  return {
    invoice: {
      id: crypto.randomBytes(12).toString("hex"),
      number,
      date,
      title: co.trn && vatRate > 0 ? "فاتورة ضريبية" : "فاتورة",
      titleEn: co.trn && vatRate > 0 ? "Tax Invoice" : "Invoice",
      company: co,
      customer: { name: custName, phone: String(customer.phone || "").trim(), email: String(customer.email || "").trim(), trn: custTrn },
      items: lines.map((l) => ({ description: l.description, qty: l.qty, unitPrice: aed(l.unitFils), amount: aed(l.amountFils), net: aed(l.netFils), vat: aed(l.vatFils), gross: aed(l.grossFils) })),
      currency: String(input.currency || "AED").toUpperCase(),
      vatRate,
      pricesIncludeVat: inclusive,
      subtotal: aed(subtotalFils),
      vat: aed(vatFils),
      total: aed(totalFils),
      notes: String(input.notes || "").trim(),
      createdAt: now.toISOString(),
    },
  };
}

const INVOICE_TOOL = {
  name: "create_invoice",
  description: "إنشاء فاتورة لعميل كملف PDF. يرسم النظام الفاتورة ويظهر لنواف زر «فتح الفاتورة / تحميل PDF» تحت ردّك، ومنه يحمّلها أو يشاركها. الحسابات (المجموع، ضريبة القيمة المضافة، الإجمالي) يحسبها النظام بنفسه — لا تحسبها أنت. اسأل نواف عن أي معلومة ناقصة (اسم العميل، البنود والأسعار) قبل الإنشاء.",
  input_schema: {
    type: "object",
    properties: {
      number: { type: "string", description: "رقم الفاتورة كما طلبه نواف (مثل 0002). اتركه فارغًا ليأخذ الرقم التالي تلقائيًا." },
      date: { type: "string", description: "تاريخ الفاتورة YYYY-MM-DD. فارغ = اليوم." },
      customer: {
        type: "object",
        properties: {
          name: { type: "string", description: "اسم العميل أو الشركة." },
          phone: { type: "string" },
          email: { type: "string" },
          trn: { type: "string", description: "الرقم الضريبي للعميل (15 رقم) إن كان مسجلًا." },
        },
        required: ["name"],
      },
      items: {
        type: "array",
        description: "بنود الفاتورة.",
        items: {
          type: "object",
          properties: {
            description: { type: "string", description: "وصف البند، مثل: باقة عمرة 5 ليالي — شخصين." },
            qty: { type: "number", description: "الكمية (افتراضي 1)." },
            unitPrice: { type: "number", description: "سعر الوحدة بالدرهم." },
          },
          required: ["description", "unitPrice"],
        },
      },
      vatRate: { type: "number", description: "نسبة ضريبة القيمة المضافة. افتراضي 5. ضع 0 إن قال نواف بدون ضريبة." },
      pricesIncludeVat: { type: "boolean", description: "true إن كانت الأسعار المذكورة شاملة الضريبة. افتراضي false (تُضاف الضريبة فوقها)." },
      companyTrn: { type: "string", description: "الرقم الضريبي لشركة Loop (15 رقم) إن ذكره نواف — يُحفظ للفواتير القادمة." },
      company: {
        type: "object",
        description: "بيانات شركة Loop التي تظهر في رأس الفاتورة وأسفلها، إن ذكرها نواف — تُحفظ للفواتير القادمة. لا تخترع أيًا منها.",
        properties: {
          address: { type: "string", description: "عنوان الشركة (المدينة، المبنى…)." },
          email: { type: "string" },
          website: { type: "string" },
          bankName: { type: "string", description: "اسم البنك لتحويل المبلغ." },
          accountName: { type: "string", description: "اسم صاحب الحساب البنكي." },
          iban: { type: "string", description: "رقم IBAN." },
        },
      },
      notes: { type: "string", description: "ملاحظات تظهر أسفل الفاتورة (شروط الدفع، الحساب البنكي…)." },
      replace: { type: "boolean", description: "true فقط إن طلب نواف استبدال فاتورة سابقة بنفس الرقم." },
    },
    required: ["customer", "items"],
  },
};

module.exports = { buildInvoice, INVOICE_TOOL, DEFAULT_COMPANY };
