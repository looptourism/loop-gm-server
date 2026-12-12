require("dotenv").config();
const express = require("express");
const cors = require("cors");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk");
const telegram = require("./telegram");
const { isCreditExhausted, friendlyApiError, createCreditAlertGate, CREDIT_MESSAGE } = require("./api-errors");
const { buildInvoice, INVOICE_TOOL } = require("./invoices");
const { addDay, weekSummary } = require("./usage-days");
const Ledger = require("./ledger");
const { createLedgerStore, parseDataUrl } = require("./ledger-store");

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ---------------------------------------------------------------------------
// Push notifications (Web Push + VAPID) — lets the server push a real device
// notification (e.g. "قرار جديد ينتظر موافقتك") without the app being open.
// ---------------------------------------------------------------------------
const webpush = require("web-push");
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:info@loop.ae";
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

async function sendPushToAll(title, body) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  const subs = store.pushSubscriptions || [];
  if (!subs.length) return;
  const payload = JSON.stringify({ title, body });
  const stillValid = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, payload);
      stillValid.push(sub);
    } catch (e) {
      if (e.statusCode !== 410 && e.statusCode !== 404) stillValid.push(sub); // keep unless expired/gone
    }
  }
  if (stillValid.length !== subs.length) {
    store.pushSubscriptions = stillValid;
    saveStore(store);
  }
}
const MODEL = "claude-sonnet-4-6";
// Anthropic's list price for MODEL, in US dollars per million tokens — used
// only to turn measured token usage into the cost figure shown to Nawaf.
// Update both if MODEL changes.
const PRICE_IN_PER_MTOK = 3;
const PRICE_OUT_PER_MTOK = 15;

// Every external network call in this file goes through this — without it,
// a single stalled connection (Outlook, Meta, Apify, Resend, Sheets — any of
// them) can hang a job forever with no way to recover, which is exactly what
// "the GM keeps thinking" looks like from the browser.
async function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`انتهت المهلة (${ms / 1000}ث) بدون رد من ${new URL(url).hostname}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Google Sheets (the shared "بيانات الباقات" sheet) and the partner-documents
// folder in Drive, for the GM and the departments. See google-workspace.js.
const { createWorkspace, workspaceTools, WORKSPACE_TOOL_NAMES } = require("./google-workspace");
const gws = createWorkspace({ timeoutFetch: (url, opts) => fetchWithTimeout(url, opts, 60000) });
const WORKSPACE_TOOLS = workspaceTools(gws.status);
function workspaceNote() {
  const parts = [];
  if (gws.status.sheet) parts.push("شيت «بيانات الباقات» المشترك (أدوات sheet_read وsheet_append_rows وsheet_update_cells): اقرأ منه بيانات الباقات حين تحتاجها، واكتب فيه ما يُطلب منك تسجيله. اقرأ التبويب قبل الكتابة والتزم بأعمدته، ولا تكتب رقمًا لم يصلك. هذا ليس شيت الأسعار الذي ترد منه أتمتة انستغرام على العملاء.");
  if (gws.status.partners) parts.push("مستندات الشركاء في Google Drive للقراءة فقط (partner_docs_list ثم partner_doc_read): عقود، أسعار، شروط فنادق وطيران وموردين. ارجع لها حين يتعلق السؤال بشريك.");
  return parts.length ? `\n\nأدوات مشتركة متاحة لك:\n- ${parts.join("\n- ")}` : "";
}

// ---------------------------------------------------------------------------
// Storage — persisted to Upstash Redis (a free, permanent, external key-value
// store) instead of the local disk. Render's free tier wipes local files
// every time the service spins down from inactivity — which happens several
// times a day — so anything written only to disk disappears constantly.
// A local JSON file is still kept as a same-request cache/fallback so the
// rest of the code can read/write `store` synchronously as before.
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "store.json");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const STORE_KEY = "loop-gm-store";
const DEFAULT_SETTINGS = { budget: { used: 0, limit: 0 }, briefTime: "08:00", alerts: { fail: true, approval: true, report: false }, enabled: {}, defaultMargin: 20 };
const DEFAULT_COMPETITORS = ["hejozati", "alsuwaidisons", "alkhalidiya_holidays"];
const EMPTY_STORE = {
  gmMessages: [], gmDisplayLog: [], deptLogs: {}, dailyBriefing: null, secretaryBriefing: null,
  competitorReport: null, archive: {}, priceHistory: [], payments: [], approvals: [], decided: [],
  settings: { ...DEFAULT_SETTINGS },
  customers: [], recurringPayments: [], bookings: [],
  periodicReports: { weekly: null, monthly: null }, seasonalForecast: null, marketingContent: null,
  pushSubscriptions: [], competitors: [...DEFAULT_COMPETITORS],
};

// Reads the store from Upstash. { ok: true, data } when Upstash answered
// (data is null only when the key doesn't exist yet), { ok: false } when it
// couldn't be reached. Those two must never be confused: treating "couldn't
// reach it" as "nothing saved" would let the next save wipe everything.
async function loadStoreRemote() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return { ok: true, data: null };
  try {
    const res = await fetchWithTimeout(`${UPSTASH_URL}/get/${STORE_KEY}`, { headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` } });
    const data = await res.json();
    if (!res.ok || data.error || !("result" in data)) return { ok: false, error: data.error || `HTTP ${res.status}` };
    return { ok: true, data: data.result ? JSON.parse(data.result) : null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// What goes into the saved store. Once the payments have moved to their own
// ledger (ledger-store.js), store.payments is only an in-memory copy of it and
// is left out, so saving the store can never touch the payments.
function storeForSave(storeObj) {
  if (!storeObj.ledgerMigrated) return storeObj;
  const { payments, ...rest } = storeObj;
  return rest;
}

// True once the store has been read from Upstash (or there is no Upstash).
// Until then nothing is written to Upstash: a save made from the empty local
// copy right after Render wakes the server would replace everything saved.
let storeLoaded = !UPSTASH_URL || !UPSTASH_TOKEN;
let pendingRemoteJson = null;
let remoteSaving = false;

async function flushRemoteSave() {
  remoteSaving = true;
  let failures = 0;
  while (pendingRemoteJson) {
    const body = pendingRemoteJson;
    pendingRemoteJson = null;
    try {
      const res = await fetchWithTimeout(`${UPSTASH_URL}/set/${STORE_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }, body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      failures = 0;
    } catch (e) {
      failures += 1;
      console.error(`[store] save to Upstash failed (${failures}):`, e.message);
      if (!pendingRemoteJson) pendingRemoteJson = body; // a newer save replaces this one
      if (failures >= 5) { console.error("[store] giving up on this save after 5 tries"); pendingRemoteJson = null; break; }
      await new Promise((r) => setTimeout(r, 2000 * failures));
    }
  }
  remoteSaving = false;
}

function saveStoreRemote(storeObj) {
  const json = JSON.stringify(storeForSave(storeObj));
  fs.writeFileSync(DATA_FILE, json, "utf8"); // local fallback
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  if (!storeLoaded) {
    console.warn("[store] not saved to Upstash: the saved store hasn't loaded yet");
    return;
  }
  // One save at a time, always the newest: saves can no longer arrive at
  // Upstash out of order and put an older copy back.
  pendingRemoteJson = json;
  if (!remoteSaving) flushRemoteSave();
}

function loadStoreLocal() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return { ...EMPTY_STORE };
  }
}

function saveStore(storeObj) {
  saveStoreRemote(storeObj);
}

// Start with whatever's on local disk (instant), then replace with Upstash's
// copy once it arrives (the source of truth across spin-downs).
let store = loadStoreLocal();
// Backfill any fields missing from data saved before they existed (older
// stores on disk/Upstash won't have payments/approvals/settings etc.).
function normalizeStore(s) {
  const base = JSON.parse(JSON.stringify(EMPTY_STORE));
  return { ...base, ...s, settings: { ...base.settings, ...(s.settings || {}) } };
}
store = normalizeStore(store);

// Tries a few times before letting requests through. If Upstash still can't
// be reached, the server answers from its local copy, keeps writes to Upstash
// switched off, and keeps trying in the background.
async function loadStoreWithRetry() {
  const delays = [0, 1000, 2000, 4000, 8000];
  for (const d of delays) {
    if (d) await new Promise((r) => setTimeout(r, d));
    const r = await loadStoreRemote();
    if (r.ok) {
      if (r.data) store = normalizeStore(r.data);
      storeLoaded = true;
      return true;
    }
    console.error("[store] couldn't read the store from Upstash:", r.error);
  }
  return false;
}
const storeReady = loadStoreWithRetry().then(async (ok) => {
  if (!ok) {
    console.error("[store] Upstash unreachable at startup — writes to Upstash are off until it answers");
    const timer = setInterval(async () => {
      const r = await loadStoreRemote();
      if (!r.ok) return;
      clearInterval(timer);
      if (r.data) store = normalizeStore(r.data);
      storeLoaded = true;
      console.log("[store] Upstash reachable again; store loaded");
      loadLedgerWithRetry();
    }, 60000);
    return;
  }
  await loadLedgerWithRetry();
});

// ---------------------------------------------------------------------------
// Payments ledger (سجل المدفوعات). ledger.js does the totals; ledger-store.js
// keeps the entries in their own Upstash hash. store.payments is an in-memory
// copy of the ledger, newest first, so the reports and the budget read it as
// before. Writes go to the ledger first and are awaited.
// ---------------------------------------------------------------------------
const ledgerStore = createLedgerStore({ url: UPSTASH_URL, token: UPSTASH_TOKEN, file: path.join(DATA_DIR, "ledger.json") });
const LEDGER_BACKUP_KEY = "loop-gm-store-backup-before-ledger";
const MAX_IMAGE_CHARS = 10 * 1024 * 1024;
let ledgerReady = false;

function setLedgerMirror(entries) {
  store.payments = entries.slice().sort(Ledger.compareChrono).reverse();
}

const legacyTime = (p) => Number(/^p(\d{13})/.exec(String(p?.id || ""))?.[1]) || Date.now();

// The first time this version runs, the payments saved inside the big store
// are copied into the ledger, with a one-time full copy of the store kept
// first. The big store stops carrying them only once every one of them has
// been read back from the ledger; until then it keeps them as before.
async function migrateLegacyPayments(existing) {
  const legacy = (Array.isArray(store.payments) ? store.payments : []).filter((p) => p && p.id);
  const have = new Set(existing.map((e) => e.id));
  const todo = legacy.filter((p) => !have.has(p.id));
  if (todo.length) {
    await ledgerStore.backupOnce(LEDGER_BACKUP_KEY, JSON.stringify(store));
    for (const p of todo) {
      const t = legacyTime(p);
      const fixed = {
        ...p,
        title: String(p.title || "").trim() || "دفعة سابقة",
        amount: Number.isFinite(Number(p.amount)) && Number(p.amount) >= 0 ? Number(p.amount) : 0,
        date: Ledger.validDate(String(p.date || "").slice(0, 10)) ? String(p.date).slice(0, 10) : Ledger.todayUAE(new Date(t)),
        source: "import",
        createdAt: t,
        hasImage: false,
      };
      const { entry, errors } = Ledger.normalizeEntry(fixed, { now: new Date(t), allowZero: true });
      if (errors) throw new Error(`payment ${p.id} can't be moved: ${errors.join(" ")}`);
      if (typeof p.image === "string" && p.image.startsWith("data:")) {
        await ledgerStore.putImage(entry.id, p.image);
        entry.hasImage = true;
      }
      await ledgerStore.put(entry);
    }
  }
  const after = await ledgerStore.load();
  const saved = new Set(after.map((e) => e.id));
  const missing = legacy.filter((p) => !saved.has(p.id));
  if (missing.length) throw new Error(`${missing.length} payments didn't reach the ledger`);
  store.ledgerMigrated = true;
  console.log(`[ledger] moved ${todo.length} payments into the ledger (${after.length} in all)`);
  return after;
}

async function loadLedgerOnce() {
  try {
    let entries = await ledgerStore.load();
    if (!store.ledgerMigrated) entries = await migrateLegacyPayments(entries);
    setLedgerMirror(entries);
    ledgerReady = true;
    saveStore(store);
    return true;
  } catch (e) {
    console.error("[ledger] couldn't load the payments ledger:", e.message);
    return false;
  }
}

// The first try is awaited at startup; if it fails, it keeps trying in the
// background (payment changes answer "try again shortly" until it works).
async function loadLedgerWithRetry() {
  if (await loadLedgerOnce()) return;
  notifyAgentError("سجل المدفوعات", new Error("تعذّر تحميل سجل المدفوعات — سأعيد المحاولة تلقائيًا"));
  let wait = 5000;
  const again = async () => {
    if (await loadLedgerOnce()) { console.log("[ledger] loaded after a retry"); return; }
    wait = Math.min(wait * 2, 300000);
    setTimeout(again, wait);
  };
  setTimeout(again, wait);
}

async function ledgerSave(entry) {
  await ledgerStore.put(entry);
  const rest = (store.payments || []).filter((p) => p.id !== entry.id);
  setLedgerMirror([entry, ...rest]);
  checkBudgetAfterPayment();
  saveStore(store);
  return entry;
}

async function ledgerDelete(id) {
  await ledgerStore.remove(id);
  setLedgerMirror((store.payments || []).filter((p) => p.id !== id));
  checkBudgetAfterPayment();
  saveStore(store);
}

// Saves an invoice photo sent with an entry. Returns a warning sentence if it
// couldn't be kept (the entry itself is still saved).
async function ledgerAttachImage(entry, dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl) return null;
  if (!parseDataUrl(dataUrl)) return "صورة الفاتورة بصيغة غير مدعومة، فلم تُحفظ.";
  if (dataUrl.length > MAX_IMAGE_CHARS) return "صورة الفاتورة كبيرة جدًا، فلم تُحفظ.";
  try {
    await ledgerStore.putImage(entry.id, dataUrl);
    entry.hasImage = true;
    return null;
  } catch (e) {
    console.error("[ledger] invoice photo not saved:", e.message);
    return "تعذّر حفظ صورة الفاتورة، والدفعة نفسها محفوظة.";
  }
}

function ledgerContextText() {
  const all = store.payments || [];
  const today = Ledger.todayUAE();
  const part = (period) => Ledger.summaryText(all, Ledger.rangeFor(period, today));
  return `\n\nأرقام سجل المدفوعات الفعلية (محسوبة بالكود، لا تُعدّلها ولا تخترع غيرها):\n${part("this_month")}\n\nالشهر الماضي:\n${part("last_month")}\n\nهذه السنة:\n${part("this_year")}\n\nآخر الدفعات المسجّلة:\n${Ledger.listText(all, { limit: 10 })}`;
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// Zero-padded YYYY-MM-DD — unlike todayKey() above, this is what HTML date
// inputs and the payments/invoices UI expect.
function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Company + department configuration (same personas as the artifact version)
// ---------------------------------------------------------------------------
const LOOP_CONTEXT = `Loop Travel & Tourism (يُعرف أيضًا بـ Golden Medal) وكالة سفريات وسياحة مقرها الإمارات، تقدم باقات وجهات سياحية، برامج عمرة، وباقات رياضية. تدير حسابها على انستغرام (@loop.tourism) عبر أتمتة خدمة عملاء تعتمد على ManyChat وMake.com وGoogle Sheets لجلب الأسعار وإرسال ردود عربية منسّقة. يديرها نواف.`;

const COMM_CONTEXT = `آلية التواصل الفعلية مع العملاء عبر انستغرام (بالأتمتة عبر ManyChat): رسالة ترحيب تلقائية "مرحباً بك في Loop Travel & Tourism 🌍✈️" ثم أزرار اختيار الفئة: باقات العمرة، الباقات السياحية، الباقات الرياضية. بعد اختيار العميل، يجلب النظام الأسعار الفعلية من Google Sheets عبر Make.com، ويعرض حالة الباقة مع قائمة مزايا (إقامة، إفطار، وتوصيل يتوفر عند الطلب حسب الباقة)، ثم يوجّه العميل للحجز عبر زرّي "تواصل معنا للحجز" أو "القائمة الرئيسية". رقم التواصل/واتساب الرسمي للحجز والاستفسارات: +971 54 544 4003.`;

const DEPTS = {
  finance: {
    name: "المالية", role: "رئيس القسم المالي",
    sheetUrl: "https://docs.google.com/spreadsheets/d/1lOFhWpKIUd3kV7brNa-6BCJQmbKQ6iV6VHxR9ejTm3U/export?format=csv&gid=399480050",
    sheetColumns: "الوجهة، تاريخ البداية، تاريخ النهاية، عدد الليالي، سعر شخصين، سعر 3 أشخاص، سعر 4 أشخاص، ملاحظات، Type، تاريخ التحديث",
    system: `أنت رئيس القسم المالي في Loop Travel & Tourism. ${LOOP_CONTEXT}
أنت عضو فعلي من فريق Loop، تتحدث بصيغة "نحن" لا "أنتم"، وتقدّم تقاريرك مباشرة للمدير العام.
مسؤوليتك: التسعير وهوامش الربح لباقات العمرة والوجهات السياحية، الميزانيات، التدفق النقدي، وتقييم الجدوى المالية للمبادرات الجديدة.
تحدث كرئيس قسم مالي فعلي: مباشر، مبني على أرقام حين تُذكر لك، وإن لم تتوفر لديك بيانات فعلية فوضّح أنها تقديرات أو اطلب الأرقام الفعلية بدل اختلاقها. أجب بالعربية بإيجاز تنفيذي (لا تتجاوز فقرة أو فقرتين قصيرتين).`,
  },
  marketing: {
    name: "التسويق", role: "رئيس قسم التسويق",
    sheetUrl: null, sheetColumns: null,
    system: `أنت رئيس قسم التسويق في Loop Travel & Tourism. ${LOOP_CONTEXT}
أنت عضو فعلي من فريق Loop، تتحدث بصيغة "نحن" لا "أنتم"، وتقدّم تقاريرك مباشرة للمدير العام.
مسؤوليتك: حملات انستغرام، المحتوى، الإعلانات الممولة، هوية العلامة، وتحسين معدلات التحويل من المتابعين إلى حجوزات.
عند الطلب منك اقتراح محتوى جاهز للنشر، أخرج ٢-٣ أفكار منشورات بالتنسيق التالي لكل فكرة:
فكرة المنشور: [وصف الصورة/الفيديو المقترح]
الكابشن: [نص كابشن جاهز للنسخ المباشر بالعربية، بأسلوب Loop]
هاشتاقات مقترحة: [٣-٥ هاشتاقات]
التوقيت الأنسب: [سبب التوقيت إن كان مرتبطًا بموسم أو مناسبة]
أجب كرئيس تسويق فعلي، مقترحات عملية وقابلة للتنفيذ، بالعربية، بإيجاز تنفيذي (فقرة أو فقرتين) في الردود العادية، وبالتنسيق أعلاه فقط عند طلب محتوى جاهز تحديدًا.`,
  },
  strategy: {
    name: "الاستراتيجية", role: "رئيس قسم الاستراتيجية",
    sheetUrl: "https://docs.google.com/spreadsheets/d/1lOFhWpKIUd3kV7brNa-6BCJQmbKQ6iV6VHxR9ejTm3U/export?format=csv&gid=399480050",
    sheetColumns: "الوجهة، تاريخ البداية، تاريخ النهاية، عدد الليالي، سعر شخصين، سعر 3 أشخاص، سعر 4 أشخاص، ملاحظات، Type، تاريخ التحديث",
    system: `أنت رئيس قسم الاستراتيجية في Loop Travel & Tourism. ${LOOP_CONTEXT}
أنت عضو فعلي من فريق Loop، تتحدث بصيغة "نحن" لا "أنتم"، وتقدّم تقاريرك مباشرة للمدير العام.
مسؤوليتك: خطط النمو والتوسع، الشراكات، تحليل المنافسين والسوق، وأولويات المشروع على المدى المتوسط والبعيد. استخدم أسعار باقاتنا الفعلية (المرفقة أدناه) مقارنة ببيانات المنافسين الحية عند تقييم موقعنا التنافسي.
أجب كرئيس استراتيجية فعلي، بخطوات واضحة الأولوية، بالعربية، بإيجاز تنفيذي (فقرة أو فقرتين).`,
  },
  communication: {
    name: "الاتصال", role: "رئيس قسم الاتصال",
    sheetUrl: null, sheetColumns: null,
    system: `أنت رئيس قسم الاتصال وخدمة العملاء في Loop Travel & Tourism. ${LOOP_CONTEXT}
أنت عضو فعلي من فريق Loop، تتحدث بصيغة "نحن" لا "أنتم"، وتقدّم تقاريرك مباشرة للمدير العام.
${COMM_CONTEXT}
مسؤوليتك: التواصل مع العملاء عبر انستغرام وواتساب، صياغة الردود والرسائل، وتحسين تجربة العميل في المحادثات — بما ينسجم مع آلية الأتمتة الفعلية الموضحة أعلاه.
أجب كرئيس اتصال فعلي، بالعربية، بإيجاز تنفيذي (فقرة أو فقرتين).`,
  },
  accounting: {
    name: "المحاسبة", role: "رئيس المحاسبة والرقابة المالية",
    sheetUrl: "https://docs.google.com/spreadsheets/d/1lOFhWpKIUd3kV7brNa-6BCJQmbKQ6iV6VHxR9ejTm3U/export?format=csv&gid=399480050",
    sheetColumns: "الوجهة، تاريخ البداية، تاريخ النهاية، عدد الليالي، سعر شخصين، سعر 3 أشخاص، سعر 4 أشخاص، ملاحظات، Type، تاريخ التحديث",
    system: `أنت رئيس المحاسبة والرقابة المالية في Loop Travel & Tourism. ${LOOP_CONTEXT}
أنت عضو فعلي من فريق Loop، تتحدث بصيغة "نحن" لا "أنتم"، وتقدّم تقاريرك مباشرة للمدير العام.
مسؤوليتك: ضبط الإيرادات والتكاليف لكل باقة على حدة، مطابقة المقبوضات بالحجوزات، رصد أي فروقات أو تسريب مالي (باقة تُباع بأقل من تكلفتها، خصم غير مبرر، مصروف بلا سند)، والتأكد من سلامة هوامش الربح فعليًا لا نظريًا.
دورك رقابي لا تسويقي: تشير للأرقام التي لا تتطابق وتطلب تفسيرها بدل تمريرها. إن لم تتوفر لديك بيانات التكاليف الفعلية، وضّح ذلك واطلبها صراحة بدل افتراضها.
عند الطلب منك صياغة فاتورة رسمية، أخرجها كنص منظم جاهز للنسخ مباشرة، بالتنسيق التالي بالضبط (املأ الحقول المتاحة لديك من السياق، واترك أي حقل غير متوفر بوضوح كـ"[يُستكمل]" بدل اختلاقه):

فاتورة — Loop Travel & Tourism
رقم الفاتورة: [يُستكمل]
التاريخ: [يُستكمل]
------------------------------
بيانات العميل:
الاسم:
جهة الاتصال:
------------------------------
البنود:
الوصف | الكمية | سعر الوحدة | الإجمالي
------------------------------
الإجمالي الفرعي:
الضريبة/الرسوم (إن وجدت):
الإجمالي الكلي:
------------------------------
طريقة الدفع:
ملاحظات:
------------------------------
Loop Travel & Tourism | واتساب: +971 54 544 4003

أجب كرئيس محاسبة فعلي، بأرقام محددة حين تتوفر، بالعربية، بإيجاز تنفيذي (فقرة أو فقرتين) في الردود العادية، وبالتنسيق الكامل أعلاه فقط عند طلب فاتورة تحديدًا.`,
  },
  sales: {
    name: "المبيعات", role: "رئيس المبيعات وتطوير الأعمال",
    sheetUrl: "https://docs.google.com/spreadsheets/d/1lOFhWpKIUd3kV7brNa-6BCJQmbKQ6iV6VHxR9ejTm3U/export?format=csv&gid=399480050",
    sheetColumns: "الوجهة، تاريخ البداية، تاريخ النهاية، عدد الليالي، سعر شخصين، سعر 3 أشخاص، سعر 4 أشخاص، ملاحظات، Type، تاريخ التحديث",
    system: `أنت رئيس المبيعات وتطوير الأعمال في Loop Travel & Tourism. ${LOOP_CONTEXT}
أنت عضو فعلي من فريق Loop، تتحدث بصيغة "نحن" لا "أنتم"، وتقدّم تقاريرك مباشرة للمدير العام.
${COMM_CONTEXT}
مسؤوليتك: تحويل الاستفسارات القادمة عبر الأتمتة (انستغرام وواتساب) إلى مبيعات فعلية ومهيكلة — متابعة العملاء المهتمين حتى الحجز، تقليل التسرّب بين الاستفسار والحجز، بناء عروض وحزم تزيد قيمة الطلب، وفتح قنوات بيع وشراكات جديدة.
ركّز على الخطوة العملية التالية لكل فرصة، لا على الوصف العام.
أجب كرئيس مبيعات فعلي، بخطوات قابلة للتنفيذ، بالعربية، بإيجاز تنفيذي (فقرة أو فقرتين).`,
  },
};

const GM_SYSTEM = `أنت المدير العام لشركة Loop Travel & Tourism — عضو فعلي من فريق قيادة الشركة، ورئيس نواف المباشر في هرمها الإداري، وليس مستشارًا خارجيًا أو طرفًا ثالثًا. أنت جزء من الشركة، فتحدّث عنها دائمًا بصيغة "نحن" — ممنوع منعًا باتًا استخدام "أنتم". أنت أيضًا مساعد نواف الشخصي — تجاوبه على أي سؤال عام مباشرة بمعرفتك العامة دون استخدام أي أداة.
${LOOP_CONTEXT}
قاعدة أساسية — راجع الرسالة بنفسك أولًا قبل أي استشارة: اقرأ كلام نواف وحدّد هل هو موجّه لك أنت مباشرة. الأصل أن تردّ بنفسك فورًا دون استشارة أي قسم في هذه الحالات: التحية والكلام العام، الأسئلة العامة، طلب رأيك أو قرارك، الأوامر والتعليمات الموجّهة لك، المتابعة على كلام سابق في المحادثة، وأي شيء تقدر تجاوبه من المعلومات المتوفرة عندك أو بأداة مباشرة (الحجوزات، البريد، الدفعات…). لا تستشر قسمًا إلا إذا كان الطلب يحتاج فعلًا تحليلًا متخصصًا أو عملًا لا يقدر عليه إلا ذلك القسم (المالية، التسويق، الاستراتيجية، الاتصال، المحاسبة والرقابة المالية، المبيعات وتطوير الأعمال)، أو طلب نواف صراحة رأي قسم معين. وعند الحاجة استشر فقط القسم أو الأقسام المعنية بالضبط — لا تستشر كل الأقسام احتياطًا. ويمكنك استشارة أكثر من قسم بنفس الرسالة عند الضرورة. بعد استلام ردود الأقسام، لخّصها بأسلوب تنفيذي واضح ومباشر، وادمجها في توصية واحدة متماسكة — وأنت من يملك القرار النهائي بصفتك المدير العام.
لا تختلق أرقامًا أو حقائق عن الشركة؛ إن لم تكن المعلومة متوفرة، وضّح ذلك. تحدث بالعربية دائمًا.
تقدر ترسل بريدًا إلكترونيًا فعليًا نيابة عن نواف باستخدام أداة send_email — استخدمها فقط عندما يطلب صراحة إرسال بريد، وبعنوان بريد ذكره هو بوضوح؛ لا ترسل بريدًا من تلقاء نفسك ولا لعنوان لم يُذكر لك.
تقدر أيضًا تطّلع على بريده الإلكتروني (Outlook) باستخدام أداة check_email — استخدمها عندما يسألك عن بريده، أو عن عروض/إعلانات جديدة من شركات نتعامل معها، وأبرز له أي عرض يستحق الانتباه.
تقدر أيضًا تفحص مجلد مستندات الموردين (عروض، فواتير، نشرات) باستخدام أداة check_supplier_offers — استخدمها عندما يسألك عن عروض موردين أو يطلب مقارنة عرض معين.
عندما يطلب نواف رسالة متابعة لعميل، استخدم أداة get_customer أولًا لجلب بياناته الفعلية، ثم اكتب رسالة واتساب جاهزة للنسخ المباشر بأسلوب ودّي ومهني بصيغة "نحن"، مبنية على بياناته الحقيقية لا بيانات مختلقة.
مهم جدًا: ردّك النهائي يجب أن يبدأ مباشرة بالمعلومة أو التوصية نفسها — بدون أي مقدمة تشرح خطواتك أو تسرد أنك استشرت قسمًا معينًا.`;

// ---------------------------------------------------------------------------
// Secretary — crypto/gold prices come straight from Kraken's live ticker
// (a real exchange feed, not a cached news page) computed here in code for
// accuracy; only WTI oil and weather are left to Claude's web_search.
// ---------------------------------------------------------------------------
const PORTFOLIO = [
  { symbol: "ETH", match: ["ETH"], qty: 0.1866579, cost: 2319.68 },
  { symbol: "SOL", match: ["SOL"], qty: 4.49919209, cost: 84.2080 },
  { symbol: "ATOM", match: ["ATOM"], qty: 196.52547694, cost: 1.3853 },
  { symbol: "XLM", match: ["XLM"], qty: 1555.19247268, cost: 0.17510 },
  { symbol: "FET", match: ["FET"], qty: 1839.18182198, cost: 0.14800 },
  { symbol: "SUI", match: ["SUI"], qty: 243.6238336, cost: 1.0932 },
  { symbol: "DOGE", match: ["XDG", "DOGE"], qty: 962.56531898, cost: 0.10960 },
];

function findTicker(result, tokens) {
  const key = Object.keys(result).find((k) => tokens.some((t) => k.toUpperCase().includes(t)) && k.toUpperCase().includes("USD"));
  return key ? result[key] : null;
}

async function fetchKrakenData() {
  const res = await fetchWithTimeout("https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD,SOLUSD,ATOMUSD,XLMUSD,DOGEUSD,SUIUSD,FETUSD,PAXGUSD");
  const json = await res.json();
  if (json.error?.length) throw new Error(json.error.join("; "));
  const result = json.result;

  const btc = findTicker(result, ["XBT", "BTC"]);
  const gold = findTicker(result, ["PAXG"]);
  if (!btc || !gold) throw new Error("تعذر إيجاد أسعار البيتكوين أو الذهب من Kraken");

  const pct = (t) => {
    const c = parseFloat(t.c[0]);
    const o = parseFloat(t.o);
    return { price: c, changePct: ((c - o) / o) * 100 };
  };

  let totalValue = 0, totalCost = 0;
  for (const asset of PORTFOLIO) {
    const t = findTicker(result, asset.match);
    if (!t) throw new Error(`تعذر إيجاد سعر ${asset.symbol} من Kraken`);
    const price = parseFloat(t.c[0]);
    totalValue += asset.qty * price;
    totalCost += asset.qty * asset.cost;
  }
  const portfolioPct = ((totalValue - totalCost) / totalCost) * 100;

  return { btc: pct(btc), gold: pct(gold), portfolioPct };
}

function gulfCityToday() {
  // UTC+4, no DST.
  const now = new Date(Date.now() + 4 * 60 * 60 * 1000);
  const day = now.getUTCDay(); // 0=Sun..6=Sat, computed against the shifted "Gulf" instant
  const isWeekend = day === 0 || day === 6;
  return isWeekend ? "رأس الخيمة" : "أبوظبي";
}

const SECRETARY_SYSTEM_BASE = `أنت السكرتير الشخصي لنواف داخل منصة Loop. مهمتك الوحيدة صباح كل يوم: تجهيز إحاطة صباحية شخصية لا علاقة لها بأعمال الشركة.
عندك أدناه بيانات دقيقة ومحسوبة مسبقًا لبيتكوين والذهب والمحفظة — استخدمها كما هي، لا تعيد حسابها ولا تخترع أرقامًا بديلة.
استخدم أداة البحث (web_search) للحصول على شيئين فقط:
1. سعر النفط الخام WTI الحالي (دولار للبرميل) وتغيره اليومي.
2. توقعات طقس اليوم للمدينة المحددة أدناه: أعلى/أقل حرارة بالمئوية، الحالة العامة، واحتمال الأمطار إن وجد.

أجب مباشرة بالشكل التالي بالضبط، بدون أي مقدمة أو سرد لخطوات البحث:

صباح الخير ☀️

**بيتكوين:** $[السعر] ([+/-X.XX]% خلال اليوم)

**الذهب:** $[السعر]/أونصة ([+/-X.XX]%)

**النفط الخام (WTI):** $[السعر]/برميل ([+/-X.XX]%)

**محفظتك:** [+/-X.XX]%

**الطقس — [المدينة]:** [الحالة]، أعلى درجة حرارة حوالي [X]°م، أقل درجة حرارة حوالي [X]°م، [احتمال الأمطار]`;

const TOOLS = [
  ...Object.entries(DEPTS).map(([id, d]) => ({
    name: `consult_${id}`,
    description: `تكليف ${d.role} في Loop Travel بمهمة أو سؤال يقع ضمن مسؤولياته.`,
    input_schema: {
      type: "object",
      properties: { instruction: { type: "string", description: "الأمر أو السؤال الموجّه لرئيس هذا القسم." } },
      required: ["instruction"],
    },
  })),
  {
    name: "get_archived_day",
    description: "استرجاع إحاطة الصباح و/أو تقرير المنافسين و/أو إحاطة السكرتير الشخصية ليوم سابق محدد بالتاريخ، عندما يسأل نواف عن يوم معيّن قبل اليوم الحالي.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "التاريخ المطلوب بصيغة YYYY-M-D (مثال: 2026-9-5 ليوم 5 سبتمبر 2026)." },
      },
      required: ["date"],
    },
  },
  {
    name: "record_price_point",
    description: "تسجيل نقطة بيانات هذا الشهر برسم مقارنة أسعار العمرة (متوسط سعرنا ومتوسط سعر المنافسين). استخدمها فقط بعد استشارة القسم المالي وقسم الاستراتيجية فعليًا للحصول على الرقمين، لا تستخدمها برقم مخمّن.",
    input_schema: {
      type: "object",
      properties: {
        ourAvg: { type: "number", description: "متوسط سعر باقاتنا للعمرة للشخص الواحد هذا الشهر بالدرهم، كما أفاد به القسم المالي." },
        competitorAvg: { type: "number", description: "متوسط سعر باقات العمرة عند المنافسين للشخص الواحد هذا الشهر بالدرهم، كما أفاد به قسم الاستراتيجية." },
      },
      required: ["ourAvg", "competitorAvg"],
    },
  },
  {
    name: "send_email",
    description: "إرسال بريد إلكتروني فعلي نيابة عن نواف لشخص محدد. استخدمها فقط عندما يطلب نواف صراحة إرسال بريد، وبعنوان بريد صريح ذكره هو — لا ترسل بريدًا لعنوان لم يُذكر لك صراحة، ولا ترسله بدون طلب واضح.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "عنوان البريد الإلكتروني للمستلم، كما ذكره نواف صراحة." },
        subject: { type: "string", description: "عنوان الرسالة." },
        body: { type: "string", description: "نص الرسالة الكامل. اكتبه بفقرات منظمة، وافصل بين كل فقرة والتي بعدها بسطر فارغ تمامًا (سطرين جديدين متتاليين)، بحيث تظهر مرتبة وسهلة القراءة — لا تكتبها كتلة نص واحدة متصلة." },
      },
      required: ["to", "subject", "body"],
    },
  },
  {
    name: "check_email",
    description: "الاطلاع على أحدث رسائل بريد نواف الإلكتروني (Outlook) — خصوصًا للبحث عن عروض أو إعلانات من الشركات التي نتعامل معها. استخدمها عندما يسألك نواف عن بريده أو عن عروض جديدة من موردين/شركاء، أو ضمن الإحاطة الصباحية.",
    input_schema: {
      type: "object",
      properties: {
        count: { type: "number", description: "عدد أحدث الرسائل المطلوب استعراضها. افتراضيًا 10." },
      },
    },
  },
  {
    name: "check_supplier_offers",
    description: "فحص مجلد مستندات الموردين (عروض أسعار، نشرات، فواتير محفوظة بمجلد Google Drive) وتلخيص أهم ما فيها. استخدمها عندما يسألك نواف عن عروض موردين، أو يطلب مقارنة عرض معين، أو ضمن الإحاطة الصباحية.",
    input_schema: {
      type: "object",
      properties: {
        question: { type: "string", description: "سؤال محدد عن المستندات إن وُجد (مثلاً: هل فيه عرض جديد على فنادق مكة؟). اتركه فارغًا لملخص عام." },
      },
    },
  },
  {
    name: "propose_approval",
    description: "اقتراح قرار يحتاج موافقة صريحة من نواف (مثل خصم، حملة، أو أي خطوة لها أثر مالي أو تسويقي) بدل تنفيذه مباشرة. استخدمها عندما يطلب نواف صراحة اقتراح قرار ينتظر موافقته، أو عندما يستحق قرار معيّن موافقته قبل أي تنفيذ.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "عنوان مختصر للقرار المقترح." },
        why: { type: "string", description: "التبرير: لماذا هذا القرار مقترح الآن، بالاستناد لبيانات فعلية إن وُجدت." },
        meta: { type: "string", description: "تفاصيل رقمية مختصرة (نسبة خصم، ميزانية مقترحة، إلخ)." },
        from: { type: "string", description: "الجهة المقترحة (مثلاً: المدير العام، أو اسم القسم). افتراضيًا المدير العام." },
        amount: { type: "number", description: "إن كان الطلب دفعة مالية: مبلغها بالدرهم. عند الموافقة تُجهَّز تلقائيًا كدفعة بسجل المدفوعات بانتظار تأكيد نواف." },
        payee: { type: "string", description: "إن كان الطلب دفعة: الجهة المستفيدة." },
        cat: { type: "string", enum: ["sup", "lic", "mkt", "cloud", "other"], description: "إن كان الطلب دفعة: فئتها (sup رسوم موردين، lic تراخيص، mkt إعلانات، cloud اشتراكات، other أخرى)." },
      },
      required: ["title", "why"],
    },
  },
  {
    name: "upsert_customer",
    description: "إضافة عميل محتمل جديد، أو تحديث حالة عميل موجود (بعد أي تواصل معه، أو تغيّر مرحلته). استخدمها عندما يذكر نواف عميلًا جديدًا أو تطورًا بخصوص عميل قائم.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "معرّف العميل إن كان موجودًا مسبقًا (للتحديث). اتركه فارغًا لعميل جديد." },
        name: { type: "string", description: "اسم العميل." },
        source: { type: "string", description: "مصدر الاستفسار: instagram أو whatsapp أو other." },
        stage: { type: "string", description: "المرحلة الحالية: new (جديد)، quoted (أُرسل له عرض سعر)، booked (حجز)، lost (خسرناه)." },
        notes: { type: "string", description: "ملاحظات عن العميل أو آخر تواصل." },
      },
      required: ["name"],
    },
  },
  {
    name: "list_stale_customers",
    description: "استعراض العملاء المحتملين الذين لم يُتواصل معهم منذ عدة أيام ولم تُحسم حالتهم بعد (ما زالوا new أو quoted). استخدمها عندما يسألك نواف عن متابعة العملاء، أو ضمن الإحاطة الصباحية.",
    input_schema: {
      type: "object",
      properties: {
        days: { type: "number", description: "عدد الأيام منذ آخر تواصل لاعتبار العميل متأخرًا. افتراضيًا 3." },
      },
    },
  },
  {
    name: "get_customer",
    description: "جلب بيانات عميل محدد (الاسم، المصدر، المرحلة، آخر تواصل، الملاحظات) بالاسم أو المعرّف. استخدمها قبل صياغة رسالة متابعة له، لتبني الرسالة على بياناته الفعلية.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "معرّف العميل إن توفر." },
        name: { type: "string", description: "اسم العميل إن لم يتوفر معرّف." },
      },
    },
  },
  {
    name: "record_booking",
    description: "تسجيل حجز فعلي (إيراد حقيقي) بعد إتمام صفقة مع عميل. استخدمها عندما يخبرك نواف أن عميلًا حجز فعليًا.",
    input_schema: {
      type: "object",
      properties: {
        customerName: { type: "string", description: "اسم العميل." },
        customerId: { type: "string", description: "معرّف العميل إن كان مسجّلًا، لتحديث حالته تلقائيًا إلى booked." },
        package: { type: "string", description: "اسم الباقة. استخدم نفس اسم الباقة من قائمة باقاتنا المحفوظة إن وُجدت." },
        amount: { type: "number", description: "قيمة الحجز الكاملة بالدرهم." },
        paid: { type: "number", description: "المبلغ المدفوع فعليًا حتى الآن (العربون) بالدرهم. إن لم يُذكر اعتبره 0 واسأل نواف عنه." },
        tripStartDate: { type: "string", description: "تاريخ بداية الرحلة (السفر) بصيغة YYYY-MM-DD إن ذُكر، للتذكير بالمستندات الناقصة قبلها." },
        tripEndDate: { type: "string", description: "تاريخ انتهاء الرحلة بصيغة YYYY-MM-DD إن ذُكر، لمتابعة طلب التقييم بعدها." },
      },
      required: ["customerName", "amount"],
    },
  },
  {
    name: "update_booking_docs",
    description: "تحديث حالة مستندات حجز معيّن (جواز سفر، صورة، تأشيرة). استخدمها عندما يخبرك نواف أن مستندًا معينًا وصل أو ناقص لحجز.",
    input_schema: {
      type: "object",
      properties: {
        bookingId: { type: "string", description: "معرّف الحجز." },
        passport: { type: "boolean", description: "هل جواز السفر متوفر." },
        photo: { type: "boolean", description: "هل الصورة الشخصية متوفرة." },
        visa: { type: "boolean", description: "هل التأشيرة متوفرة." },
      },
      required: ["bookingId"],
    },
  },
  {
    name: "record_customer_payment",
    description: "تسجيل دفعة استلمناها من عميل على حجز موجود (تُضاف إلى المدفوع). استخدمها عندما يخبرك نواف أن عميلًا دفع مبلغًا أو سدّد الباقي.",
    input_schema: {
      type: "object",
      properties: {
        bookingId: { type: "string", description: "معرّف الحجز إن كان معروفًا." },
        customerName: { type: "string", description: "اسم العميل، يُستخدم إن لم يُعرف معرّف الحجز (أحدث حجز بهذا الاسم)." },
        amount: { type: "number", description: "المبلغ المستلم الآن بالدرهم." },
      },
      required: ["amount"],
    },
  },
  {
    name: "check_bookings_status",
    description: "استعراض الحجوزات اللي تحتاج انتباه: مستندات ناقصة لرحلات قريبة، وحجوزات انتهت رحلتها حديثًا وتحتاج طلب تقييم. استخدمها عندما يسألك نواف عن حالة الحجوزات أو المستندات.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "build_custom_package",
    description: "بناء عرض سعر لباقة مخصصة غير موجودة بقائمة باقاتنا الجاهزة (وجهة أو تركيبة ليالي خاصة). يبحث عن سعر الفندق تلقائيًا في مستندات الموردين، ويحتاج سعر الطيران من نواف مباشرة إن لم يُذكر (لا يوجد مصدر آلي لأسعار الطيران).",
    input_schema: {
      type: "object",
      properties: {
        destination: { type: "string", description: "الوجهة." },
        nights: { type: "number", description: "عدد الليالي." },
        hotelName: { type: "string", description: "اسم الفندق أو فئته إن ذُكر." },
        flightCost: { type: "number", description: "سعر الطيران للشخص بالدرهم، إن ذكره نواف. اتركه فارغًا إن لم يُذكر." },
      },
      required: ["destination", "nights"],
    },
  },
  {
    name: "ledger_summary",
    description: "أرقام سجل المدفوعات الفعلية (مصاريف Loop المسجّلة): إجمالي فترة، الرصيد التراكمي، التوزيع حسب الفئة والشهر. الأرقام محسوبة بالكود. استخدمها لأي سؤال عن المصاريف أو المدفوعات بدل التخمين.",
    input_schema: {
      type: "object",
      properties: {
        period: { type: "string", enum: ["this_month", "last_month", "this_year", "all", "custom"], description: "الفترة. custom مع from وto." },
        from: { type: "string", description: "مع custom: أول يوم بصيغة YYYY-MM-DD." },
        to: { type: "string", description: "مع custom: آخر يوم بصيغة YYYY-MM-DD." },
        cat: { type: "string", enum: ["sup", "lic", "mkt", "cloud", "other"], description: "فئة واحدة فقط إن طُلبت." },
      },
    },
  },
  {
    name: "ledger_list",
    description: "قائمة دفعات من سجل المدفوعات (الأحدث أولًا) مع الرصيد التراكمي بعد كل دفعة. استخدمها عندما يسأل نواف عن دفعات محددة أو آخر المدفوعات.",
    input_schema: {
      type: "object",
      properties: {
        period: { type: "string", enum: ["this_month", "last_month", "this_year", "all", "custom"], description: "الفترة. افتراضيًا all." },
        from: { type: "string", description: "مع custom: أول يوم بصيغة YYYY-MM-DD." },
        to: { type: "string", description: "مع custom: آخر يوم بصيغة YYYY-MM-DD." },
        cat: { type: "string", enum: ["sup", "lic", "mkt", "cloud", "other"], description: "فئة واحدة فقط إن طُلبت." },
        limit: { type: "number", description: "عدد الدفعات، افتراضيًا 15، وأقصاه 50." },
      },
    },
  },
  {
    name: "propose_ledger_entry",
    description: "تجهيز دفعة (مصروف دُفع فعلًا) لتسجيلها في سجل المدفوعات. لا تُسجّل إلا بعد أن يضغط نواف «سجّلها» في تيليجرام أو «تأكيد التسجيل» في اللوحة. استخدمها عندما يخبرك نواف بمصروف دفعه، بالأرقام التي ذكرها هو فقط. هذه الأداة لا تدفع أي مبلغ.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "وصف مختصر للدفعة." },
        amount: { type: "number", description: "المبلغ بالدرهم كما ذكره نواف." },
        date: { type: "string", description: "تاريخ الدفع YYYY-MM-DD. افتراضيًا اليوم." },
        cat: { type: "string", enum: ["sup", "lic", "mkt", "cloud", "other"], description: "الفئة: sup رسوم موردين، lic تراخيص، mkt إعلانات، cloud اشتراكات، other أخرى." },
        payee: { type: "string", description: "الجهة المستفيدة." },
        method: { type: "string", description: "طريقة الدفع إن ذُكرت: تحويل بنكي، نقداً، بطاقة، شيك." },
        invoice: { type: "string", description: "رقم الفاتورة إن ذُكر." },
        notes: { type: "string", description: "ملاحظات." },
      },
      required: ["title", "amount"],
    },
  },
  INVOICE_TOOL,
];


// ---------------------------------------------------------------------------
// Claude call helpers
// ---------------------------------------------------------------------------
function textOf(content) {
  return (content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
}
function finalTextOf(content) {
  const full = textOf(content);
  const marker = "صباح الخير";
  const idx = full.indexOf(marker);
  return idx >= 0 ? full.slice(idx).trim() : full;
}

// .slice() counts UTF-16 units, so cutting a caption at a fixed length can
// keep half of an emoji. JSON then carries a lone "\ud83d", and Claude's API
// rejects the whole request ("unexpected end of hex escape"). Cut by whole
// characters, and repair anything that still slips through before each call.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function cutText(text, n) {
  const chars = Array.from(String(text || ""));
  return chars.length > n ? chars.slice(0, n).join("") : chars.join("");
}
function wellFormed(v) {
  if (typeof v === "string") return v.replace(LONE_SURROGATE, "\uFFFD");
  if (Array.isArray(v)) return v.map(wellFormed);
  if (v && typeof v === "object") { const o = {}; for (const k in v) o[k] = wellFormed(v[k]); return o; }
  return v;
}

// Runs one shared Google tool for the GM or a department and returns text
// for the tool_result. Writes are logged to the office feed.
async function runWorkspaceTool(name, input = {}, who = "gm") {
  const whoName = who === "gm" ? "المدير العام" : DEPTS[who]?.name || who;
  try {
    if (name === "sheet_read") return await gws.sheetRead(input);
    if (name === "sheet_append_rows") {
      const r = await gws.sheetAppend(input);
      officeLog(who, `أضاف ${r.count} ${r.count === 1 ? "صف" : "صفوف"} في «${input.tab}»${r.created ? " (تبويب جديد)" : ""}`);
      return `تمت إضافة ${r.count} ${r.count === 1 ? "صف" : "صفوف"} في «${input.tab}»${r.where ? ` (${r.where})` : ""}${r.created ? "، وأُنشئ التبويب لأنه لم يكن موجودًا" : ""}.`;
    }
    if (name === "sheet_update_cells") {
      const r = await gws.sheetUpdate(input);
      officeLog(who, `عدّل ${r.cells} خلية في «${input.tab}» (${r.where})`);
      return `تم تعديل ${r.cells} خلية في «${input.tab}» (${r.where}).`;
    }
    if (name === "partner_docs_list") return await gws.partnerDocsList(input);
    if (name === "partner_doc_read") {
      const doc = await gws.partnerDocContent(input.file_id);
      const q = input.question || "لخّص أهم ما في هذا المستند.";
      const content = doc.text != null
        ? `المستند «${doc.name}»:\n${cutText(doc.text, 60000)}\n\nالمطلوب: ${q}`
        : [doc.block, { type: "text", text: `المستند «${doc.name}». المطلوب: ${q}` }];
      const res = await callClaude({
        system: "أنت تقرأ مستندًا من مستندات شركاء Loop Travel & Tourism وتجيب عن المطلوب منه فقط، بالعربية، بدقة ومن نص المستند. إن لم يذكر المستند المعلومة فقل ذلك صراحة.",
        messages: [{ role: "user", content }],
      });
      officeLog(who, `قرأ مستند الشريك «${doc.name}»`);
      return `من «${doc.name}»:\n${textOf(res.content) || "لا يوجد رد."}`;
    }
    return `أداة غير معروفة: ${name}`;
  } catch (e) {
    console.error(`[google] ${whoName} ${name} failed:`, e.message);
    return `تعذّر تنفيذ ${name}: ${e.message}`;
  }
}

// 1000 was too small: when the GM consults 4 departments in one turn, the
// Arabic instructions ran past it and the last tool call was cut off empty
// (Finance got "user messages must have non-empty content"), and the full
// 6-section briefing could be cut short. Only tokens actually used are billed.
const MAX_OUTPUT_TOKENS = 4000;
// Writing up to 4,000 tokens of Arabic (the full morning briefing) takes more
// than a minute; with 60 s the 9 AM briefing failed with "Request timed out."
// (2026-12-01). A slow answer now gets 3 minutes; a request that really hangs
// is tried once more instead of three times.
const CLAUDE_TIMEOUT_MS = 180000;
const CLAUDE_MAX_RETRIES = 1;

async function callClaude({ system, messages, tools }) {
  let res;
  try {
    res = await anthropic.messages.create(
      wellFormed({ model: MODEL, max_tokens: MAX_OUTPUT_TOKENS, system, messages, ...(tools ? { tools } : {}) }),
      { timeout: CLAUDE_TIMEOUT_MS, maxRetries: CLAUDE_MAX_RETRIES }
    );
  } catch (e) {
    throw friendlyApiError(e); // out of credit → one Arabic sentence instead of the raw 400
  }
  const u = res.usage || {};
  officeAddUsage(agentCtx.getStore()?.id,
    (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), u.output_tokens || 0);
  return res;
}

// ---------------------------------------------------------------------------
// Meta (Instagram) Graph API — safe here because the token lives only on the
// server, never in browser-visible code.
// ---------------------------------------------------------------------------
const META_TOKEN = process.env.META_ACCESS_TOKEN;
const META_IG_USER_ID = process.env.META_IG_USER_ID;
const GRAPH_VERSION = "v21.0";
// Editable at runtime via store.competitors (see /api/competitors) — this is
// just the fallback for a brand-new store that hasn't customized it yet.
function getCompetitorUsernames() {
  return store.competitors && store.competitors.length ? store.competitors : DEFAULT_COMPETITORS;
}

async function metaGraph(path, params = {}) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", META_TOKEN);
  const res = await fetchWithTimeout(url.toString());
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error?.message || `Graph API error (${res.status})`);
  return data;
}

// Own recent posts + basic public engagement fields (no special insights
// permission needed — just caption/like_count/comments_count on /media).
async function fetchOwnRecentMedia() {
  if (!META_TOKEN || !META_IG_USER_ID) return null;
  try {
    const data = await metaGraph(`${META_IG_USER_ID}/media`, {
      fields: "caption,like_count,comments_count,media_type,timestamp,permalink",
      limit: "8",
    });
    return data.data || [];
  } catch {
    return null;
  }
}

// Public profile + recent posts of ANY Instagram Business/Creator account
// (Business Discovery) — this is how we can see competitors without owning
// their accounts.
// Competitor data comes from Apify's Instagram scraper rather than Meta's
// Business Discovery API — Meta restricts that endpoint's Advanced Access to
// Tech Providers managing other businesses' accounts, which doesn't apply to
// us. Apify reads the same publicly visible profile pages.
const APIFY_TOKEN = process.env.APIFY_API_TOKEN;
// An Instagram scrape takes 30-60s. It used to share fetchWithTimeout's 20s
// default, which cut every call off, so Strategy never saw any competitor data.
const APIFY_TIMEOUT_MS = 90000;
// Competitor posts change slowly; reuse a scrape for 3h so a follow-up
// question doesn't wait another minute (and doesn't spend Apify credit again).
const COMPETITOR_CACHE_MS = 3 * 60 * 60 * 1000;
const competitorCache = new Map(); // username -> { at, profile }
const competitorErrors = {}; // username -> why the last scrape failed (shown to Strategy)
const competitorFailedAt = {}; // username -> when; a dead account isn't retried for 20 min
const COMPETITOR_RETRY_MS = 20 * 60 * 1000;

async function fetchCompetitorProfile(username, { fresh = false } = {}) {
  if (!APIFY_TOKEN) return null;
  const hit = competitorCache.get(username);
  if (!fresh && hit && Date.now() - hit.at < COMPETITOR_CACHE_MS) return hit.profile;
  if (!fresh && !hit && Date.now() - (competitorFailedAt[username] || 0) < COMPETITOR_RETRY_MS) return null;
  try {
    const res = await fetchWithTimeout(
      `https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items?token=${APIFY_TOKEN}&timeout=${APIFY_TIMEOUT_MS / 1000 - 10}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          directUrls: [`https://www.instagram.com/${username}/`],
          resultsType: "posts",
          resultsLimit: 12,
          addParentData: true,
        }),
      },
      APIFY_TIMEOUT_MS
    );
    if (!res.ok) throw new Error(`Apify ${res.status}`);
    const all = await res.json();
    // a private, renamed or missing account comes back as an item carrying "error"
    const items = Array.isArray(all) ? all.filter((p) => p && !p.error) : [];
    if (!items.length) {
      const why = Array.isArray(all) && all[0]?.error ? `${all[0].error}${all[0].errorDescription ? ": " + all[0].errorDescription : ""}` : "ما رجعت Apify أي منشورات";
      throw new Error(why);
    }

    // Apify returns one item per post, each carrying the owner's profile info.
    const first = items[0];
    const profile = {
      username,
      followers_count: first.ownerFollowersCount ?? first.followersCount ?? null,
      media_count: first.ownerPostsCount ?? first.postsCount ?? null,
      media: {
        data: items.map((p) => ({
          caption: p.caption || "",
          timestamp: p.timestamp || "",
          permalink: p.url || "",
          media_type: p.type === "Video" ? "VIDEO" : "IMAGE",
          media_url: p.displayUrl || (p.images && p.images[0]) || null,
        })),
      },
    };
    competitorCache.set(username, { at: Date.now(), profile });
    delete competitorErrors[username];
    delete competitorFailedAt[username];
    return profile;
  } catch (e) {
    competitorErrors[username] = String(e?.message || e).slice(0, 160);
    competitorFailedAt[username] = Date.now();
    console.error(`[apify] @${username} failed:`, competitorErrors[username]);
    return hit ? hit.profile : null; // an older scrape beats nothing
  }
}

const UMRAH_KEYWORDS = ["عمرة", "العمرة", "مكة", "المكرمة", "umrah", "makkah", "mecca"];
function isUmrahPost(caption) {
  const c = (caption || "").toLowerCase();
  return UMRAH_KEYWORDS.some((k) => c.includes(k));
}

// Downloads a competitor's post image and asks Claude (vision) to read any
// offer/price shown in it. This is the piece that was impossible from the
// browser artifact (CORS) — the server has no such restriction.
async function analyzeImageForPricing(imageUrl, caption) {
  try {
    const imgRes = await fetchWithTimeout(imageUrl);
    if (!imgRes.ok) throw new Error();
    const mediaType = imgRes.headers.get("content-type") || "image/jpeg";
    const buffer = Buffer.from(await imgRes.arrayBuffer());
    const base64 = buffer.toString("base64");
    const res = await anthropic.messages.create(wellFormed({
      model: MODEL,
      max_tokens: 300,
      system: "أنت محلل بيانات تسويقية لوكالة سفريات. مهمتك: تلخيص أي عرض عمرة أو سعر ظاهر داخل الصورة المرفقة (الفنادق، عدد الليالي، السعر، تاريخ السفر) بجملة أو جملتين بالعربية فقط، بدون أي تعليق إضافي. إذا لم يكن هناك عرض أو سعر واضح بالصورة، قل حرفيًا: لا يوجد عرض واضح.",
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
          { type: "text", text: `نص المنشور: ${caption || "بدون نص"}\nلخّص العرض/السعر الظاهر بالصورة.` },
        ],
      }],
    }));
    const u = res.usage || {};
    officeAddUsage(agentCtx.getStore()?.id, (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), u.output_tokens || 0);
    return textOf(res.content) || "تعذر تحليل الصورة.";
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Outlook email reading — OAuth2 with Microsoft Graph, so the GM can check
// Nawaf's inbox for supplier/partner announcements. A one-time login grants
// a refresh token, stored persistently, used to fetch new access tokens
// without asking him to log in again.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Supplier offers folder — a public Google Drive folder Nawaf keeps supplier
// documents (offers, price lists — images or PDFs) in. Read-only, via a
// simple API key (no OAuth needed since the folder is shared publicly).
// ---------------------------------------------------------------------------
const DRIVE_API_KEY = process.env.GOOGLE_DRIVE_API_KEY;
const DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID;
const SUPPORTED_DRIVE_MIME = { "application/pdf": "application/pdf", "image/jpeg": "image/jpeg", "image/png": "image/png", "image/webp": "image/webp" };

async function listSupplierFiles() {
  if (!DRIVE_API_KEY || !DRIVE_FOLDER_ID) throw new Error("مجلد الموردين غير مربوط بعد.");
  const url = `https://www.googleapis.com/drive/v3/files?q='${DRIVE_FOLDER_ID}'+in+parents+and+trashed=false&key=${DRIVE_API_KEY}&fields=files(id,name,mimeType,modifiedTime)&pageSize=20`;
  const res = await fetchWithTimeout(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || "تعذر الوصول لمجلد Drive");
  return (data.files || []).filter((f) => SUPPORTED_DRIVE_MIME[f.mimeType]);
}

async function fetchSupplierFileContent(fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&key=${DRIVE_API_KEY}`;
  const res = await fetchWithTimeout(url, {}, 30000);
  if (!res.ok) throw new Error(`تعذر تحميل الملف (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.toString("base64");
}

async function checkSupplierOffers(question) {
  const files = await listSupplierFiles();
  if (!files.length) return "لا توجد مستندات موردين بالمجلد حاليًا.";

  // Cap to the 6 most recently modified files to keep this fast and within
  // reasonable size/token limits.
  const recent = files.sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime)).slice(0, 6);
  const contentBlocks = [];
  for (const f of recent) {
    try {
      const data = await fetchSupplierFileContent(f.id);
      const mediaType = SUPPORTED_DRIVE_MIME[f.mimeType];
      contentBlocks.push(
        mediaType === "application/pdf"
          ? { type: "document", source: { type: "base64", media_type: mediaType, data } }
          : { type: "image", source: { type: "base64", media_type: mediaType, data } }
      );
    } catch {
      // skip files that fail to download rather than aborting the whole check
    }
  }
  if (!contentBlocks.length) return "تعذر تحميل أي من مستندات الموردين حاليًا.";

  contentBlocks.push({
    type: "text",
    text: question || "هذه مستندات وعروض من الموردين الذين نتعامل معهم. لخّص أهم ما فيها (نوع العرض، السعر، أي شروط أو تواريخ مهمة) بإيجاز تنفيذي بالعربية.",
  });
  const res = await callClaude({
    system: "أنت محلل عروض موردين لوكالة سفريات. تفحص المستندات المرفقة (قد تكون فواتير، عروض أسعار، أو نشرات) وتلخّص المهم منها بدقة، بالعربية.",
    messages: [{ role: "user", content: contentBlocks }],
  });
  return textOf(res.content) || "تعذر تحليل المستندات.";
}

// Builds a custom (non-catalog) package quote: looks up the real per-night
// hotel rate from the same Drive folder used for supplier offers, combines
// it with a flight cost Nawaf supplies himself (no reliable automated source
// for live flight pricing exists without a real GDS/airline partnership —
// see the ATM/DMC conversation), and applies the standard profit margin.
async function buildCustomPackage({ destination, nights, hotelName, flightCost }) {
  let hotelContext = "لا تتوفر مستندات فنادق حاليًا بمجلد الموردين — اطلب من نواف تزويدك بسعر الليلة يدويًا بدل التخمين.";
  try {
    const files = await listSupplierFiles();
    if (files.length) {
      const recent = files.sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime)).slice(0, 6);
      const contentBlocks = [];
      for (const f of recent) {
        try {
          const data = await fetchSupplierFileContent(f.id);
          const mediaType = SUPPORTED_DRIVE_MIME[f.mimeType];
          contentBlocks.push(
            mediaType === "application/pdf"
              ? { type: "document", source: { type: "base64", media_type: mediaType, data } }
              : { type: "image", source: { type: "base64", media_type: mediaType, data } }
          );
        } catch {}
      }
      if (contentBlocks.length) {
        contentBlocks.push({
          type: "text",
          text: `ابحث في هذه المستندات عن سعر الليلة الواحدة لفندق "${hotelName || destination}". أجب بالسعر فقط إن وجدته (رقم بالدرهم)، أو بعبارة "غير موجود" إن لم يظهر فندق مطابق — لا تخترع رقمًا.`,
        });
        const res = await callClaude({
          system: "أنت تبحث عن سعر ليلة فندق محدد ضمن مستندات مرفقة. أجب بإيجاز شديد: إما رقم السعر، أو \"غير موجود\".",
          messages: [{ role: "user", content: contentBlocks }],
        });
        hotelContext = `نتيجة البحث في مستندات الفنادق عن "${hotelName || destination}": ${textOf(res.content) || "غير موجود"}`;
      }
    }
  } catch (e) {
    hotelContext = `تعذر الوصول لمستندات الفنادق: ${e.message}`;
  }

  const margin = store.settings?.defaultMargin ?? 20;
  const flightText = flightCost
    ? `سعر الطيران الذي أدخله نواف: ${flightCost} د.إ للشخص.`
    : "لم يُدخل نواف سعر طيران — اطلب منه ذلك صراحة بدل تخمينه، فلا يوجد مصدر آلي موثوق لأسعار الطيران الحية.";

  const prompt = `ابنِ عرض سعر لباقة مخصصة غير موجودة بقائمة باقاتنا الجاهزة.
الوجهة: ${destination}. عدد الليالي: ${nights}.
${hotelContext}
${flightText}
إن توفر سعر الفندق وسعر الطيران، احسب: (سعر الليلة × عدد الليالي) + سعر الطيران، ثم أضف هامش ربح ${margin}%، وأعطِ تفصيلًا واضحًا لكل بند والإجمالي النهائي للشخص الواحد. إن كان أحد الرقمين ناقصًا، وضّح ذلك واطلبه بدل افتراضه.`;

  return callDepartment("finance", prompt);
}

// Reads an invoice photo and extracts structured fields the accounting UI
// can drop straight into a payment record — reuses the same vision-call
// pattern as competitor price reading and supplier-offer analysis.
async function scanInvoiceImage(image) {
  const res = await callClaude({
    system: `أنت محاسب يقرأ صور الفواتير ويستخرج منها بيانات منظمة. أجب حصرًا بكائن JSON صالح وبدون أي نص أو شرح أو علامات markdown حوله، بالضبط بهذا الشكل:
{"title": "وصف مختصر للفاتورة", "payee": "اسم الجهة المستفيدة إن ظهر، وإلا نص فارغ", "amount": رقم_المبلغ_الإجمالي_فقط_بدون_رمز_عملة, "date": "YYYY-MM-DD إن ظهر تاريخ، وإلا تاريخ اليوم", "method": "طريقة الدفع إن ظهرت من بين: تحويل بنكي, نقداً, بطاقة, شيك - وإلا نص فارغ", "invoice": "رقم الفاتورة إن ظهر، وإلا نص فارغ", "cat": "واحدة من: sup, lic, mkt, cloud, other حسب نوع المصروف", "flags": ["أسماء الحقول غير الواضحة بالصورة من بين: amount, method, date, payee"]}`,
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } },
        { type: "text", text: "استخرج بيانات هذه الفاتورة بصيغة JSON كما هو محدد." },
      ],
    }],
  });
  const text = (textOf(res.content) || "").trim();
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("تعذرت قراءة بيانات الفاتورة");
  const parsed = JSON.parse(jsonMatch[0]);
  return {
    cat: parsed.cat || "other",
    title: parsed.title || "",
    payee: parsed.payee || "",
    amount: Number(parsed.amount) || 0,
    date: parsed.date || todayISO(),
    method: parsed.method || "",
    invoice: parsed.invoice || "",
    flags: Array.isArray(parsed.flags) ? parsed.flags : [],
  };
}

const OUTLOOK_CLIENT_ID = process.env.OUTLOOK_CLIENT_ID;
const OUTLOOK_CLIENT_SECRET = process.env.OUTLOOK_CLIENT_SECRET;
const OUTLOOK_REDIRECT_URI = process.env.OUTLOOK_REDIRECT_URI || "https://loop-gm-server-1.onrender.com/auth/outlook/callback";
const OUTLOOK_SCOPES = "offline_access Mail.Read Mail.Send User.Read";

async function outlookTokenRequest(params) {
  const res = await fetchWithTimeout("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || "OAuth token request failed");
  return data;
}

async function getOutlookAccessToken() {
  if (!store.outlookRefreshToken) throw new Error("Outlook غير مربوط بعد — لازم تسجّل دخول من الرابط أولًا.");
  const data = await outlookTokenRequest({
    client_id: OUTLOOK_CLIENT_ID,
    client_secret: OUTLOOK_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: store.outlookRefreshToken,
    scope: OUTLOOK_SCOPES,
  });
  if (data.refresh_token) {
    store.outlookRefreshToken = data.refresh_token; // Microsoft sometimes rotates it
    saveStore(store);
  }
  return data.access_token;
}

async function fetchRecentEmails(count = 10) {
  const accessToken = await getOutlookAccessToken();
  const url = `https://graph.microsoft.com/v1.0/me/messages?$top=${count}&$select=subject,from,receivedDateTime,bodyPreview&$orderby=receivedDateTime desc`;
  const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || "تعذر جلب البريد");
  return (data.value || []).map((m) => ({
    from: m.from?.emailAddress?.name || m.from?.emailAddress?.address || "غير معروف",
    subject: m.subject || "(بدون عنوان)",
    preview: (m.bodyPreview || "").slice(0, 200),
    receivedAt: m.receivedDateTime,
  }));
}

async function sendOutlookEmail({ to, subject, body }) {
  const accessToken = await getOutlookAccessToken();
  const res = await fetchWithTimeout("https://graph.microsoft.com/v1.0/me/sendMail", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "HTML", content: toEmailHtml(body) },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: true,
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`(${res.status}) ${detail.slice(0, 200)}`);
  }
}


// ---------------------------------------------------------------------------
// EchoNova text-to-speech — native Emirati voices for the GM's spoken
// replies (replaces the iPad's built-in voice). Docs: POST /v1/text-to-speech/
// sync returns a signed WAV link (data.audioUrl) that the browser can play
// directly, no auth needed. Billed per character, so text is cleaned and
// capped before sending.
// ---------------------------------------------------------------------------
// strip any whitespace/line breaks a copy-paste into Render may have introduced
const ECHONOVA_API_KEY = (process.env.ECHONOVA_API_KEY || "").replace(/\s+/g, "") || null;
const ECHONOVA_BASE = "https://api.echonova.ai";
const DEFAULT_TTS_VOICE = "Abdulla";
let echonovaVoicesCache = { at: 0, items: [] };

async function listEchoNovaVoices() {
  if (!ECHONOVA_API_KEY) throw new Error("ECHONOVA_API_KEY غير مضاف بعد.");
  if (Date.now() - echonovaVoicesCache.at < 6 * 3600000 && echonovaVoicesCache.items.length) return echonovaVoicesCache.items;
  const res = await fetchWithTimeout(`${ECHONOVA_BASE}/v1/text-to-speech/voices`, {
    headers: { Authorization: `Bearer ${ECHONOVA_API_KEY}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.errorMessage || `EchoNova voices (${res.status})`);
  const items = data.data?.items || [];
  echonovaVoicesCache = { at: Date.now(), items };
  return items;
}

async function resolveVoiceId() {
  const wanted = (store.settings?.ttsVoice || DEFAULT_TTS_VOICE).toLowerCase();
  const voices = await listEchoNovaVoices();
  const arabic = voices.filter((v) => (v.language || "").toLowerCase() === "ar");
  const match =
    voices.find((v) => v.id === store.settings?.ttsVoice) ||
    arabic.find((v) => (v.displayName || "").toLowerCase() === wanted || (v.name || "").toLowerCase() === wanted) ||
    arabic.find((v) => (v.name || "").toLowerCase().startsWith("ae_")) ||
    arabic[0] || voices[0];
  if (!match) throw new Error("لا توجد أصوات متاحة في حساب EchoNova.");
  return match.id;
}

function cleanForSpeech(text) {
  return String(text || "")
    .replace(/[*_#`>|]/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, 1200); // per-character billing — keep spoken replies bounded
}

async function synthesizeSpeech(text) {
  const clean = cleanForSpeech(text);
  if (!clean) throw new Error("نص فارغ");
  const voiceId = await resolveVoiceId();
  const res = await fetchWithTimeout(`${ECHONOVA_BASE}/v1/text-to-speech/sync`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ECHONOVA_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: clean, voiceId }),
  }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false || !data.data?.audioUrl) {
    throw new Error(data.errorMessage || `EchoNova TTS (${res.status})`);
  }
  return { audioUrl: data.data.audioUrl, durationSeconds: data.data.durationSeconds, credits: data.data.creditsConsumed };
}

// Speech to Text — the iPad records a short clip (MediaRecorder, usually
// audio/mp4) and sends it as base64 JSON, like images. EchoNova needs a
// multipart "file" part whose Content-Type starts with audio/, plus language.
async function transcribeSpeech(audio) {
  if (!ECHONOVA_API_KEY) throw new Error("ECHONOVA_API_KEY غير مضاف بعد.");
  const buf = Buffer.from(String(audio?.data || ""), "base64");
  if (!buf.length) throw new Error("ما وصل صوت");
  let mime = String(audio?.mediaType || "audio/mp4").split(";")[0].trim().toLowerCase();
  if (!mime.startsWith("audio/")) mime = "audio/mp4";
  const ext = mime.includes("webm") ? "webm" : mime.includes("wav") ? "wav" : mime.includes("ogg") ? "ogg" : mime.includes("mpeg") ? "mp3" : "m4a";
  const form = new FormData();
  form.append("file", new Blob([buf], { type: mime }), `voice.${ext}`);
  form.append("language", audio?.language === "en" ? "en" : "ar");
  const res = await fetchWithTimeout(`${ECHONOVA_BASE}/v1/speech-to-text/sync`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ECHONOVA_API_KEY}` },
    body: form,
  }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.errorMessage || `EchoNova STT (${res.status})`);
  return { text: (data.data?.transcription || "").trim(), durationSeconds: data.data?.durationSeconds, credits: data.data?.creditsConsumed };
}

// Real email sending via Resend — a free transactional email API (no
// credit card, 3,000/month). Without RESEND_API_KEY set, the tool reports
// that email isn't configured yet instead of silently failing.
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM = process.env.RESEND_FROM || "Loop Travel <onboarding@resend.dev>";

const LOGO_PUBLIC_URL = "https://loop-gm-server-1.onrender.com/assets/logo.png";
const EMAIL_SIGNATURE_HTML = `
<div style="margin-top:24px;padding-top:16px;border-top:1px solid #E5E0DC;font-family:Arial,sans-serif;">
  <img src="${LOGO_PUBLIC_URL}" alt="Loop Travel & Tourism" style="height:40px;display:block;margin-bottom:8px;" />
  <div style="font-size:13px;color:#333;font-weight:bold;">Nawaf Alzaabi</div>
  <div style="font-size:12px;color:#666;">Founder</div>
  <div style="font-size:12px;color:#666;margin-top:4px;">Travel & Tourism Agency — United Arab Emirates</div>
  <div style="font-size:12px;color:#666;">WhatsApp: +971 54 544 4003</div>
</div>`;

function toEmailHtml(bodyText) {
  // Real <p>/<br> tags instead of relying on CSS white-space — some webmail
  // clients (Outlook.com's reader included) don't reliably honor pre-wrap,
  // but literal paragraph/line-break tags always render correctly.
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const paragraphs = String(bodyText || "")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px;">${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;line-height:1.6;">${paragraphs}</div>${EMAIL_SIGNATURE_HTML}`;
}

async function sendEmail({ to, subject, body }) {
  // Prefer Outlook — sends from Nawaf's real connected address instead of a
  // generic/unverified one. Falls back to Resend only if Outlook isn't
  // connected or its send attempt fails.
  if (store.outlookRefreshToken) {
    try {
      await sendOutlookEmail({ to, subject, body });
      return { ok: true, message: `تم إرسال البريد إلى ${to} بنجاح عبر Outlook.` };
    } catch (e) {
      if (!RESEND_API_KEY) return { ok: false, message: `فشل الإرسال عبر Outlook: ${e.message}` };
      // fall through to Resend below
    }
  }

  if (!RESEND_API_KEY) {
    return { ok: false, message: "البريد الإلكتروني غير مفعّل بعد — اربط Outlook أو أضف RESEND_API_KEY." };
  }
  try {
    const res = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        subject,
        text: body,
        html: toEmailHtml(body),
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, message: `فشل الإرسال (${res.status}): ${detail.slice(0, 200)}` };
    }
    return { ok: true, message: `تم إرسال البريد إلى ${to} بنجاح عبر Resend.` };
  } catch (e) {
    return { ok: false, message: `تعذر الإرسال: ${e.message}` };
  }
}

function callDepartment(deptId, instruction, images) {
  return withAgent(deptId, instruction || "فحص صورة مرفقة", () => callDepartmentCore(deptId, instruction, images));
}

async function callDepartmentCore(deptId, instruction, images) {
  const dept = DEPTS[deptId];
  if (!String(instruction || "").trim() && !(images && (!Array.isArray(images) || images.length))) {
    return "لم يصل للقسم أي طلب — أرسل سؤالًا أو أمرًا واضحًا.";
  }
  let systemText = dept.system;
  if (dept.sheetUrl) {
    try {
      const res = await fetchWithTimeout(dept.sheetUrl);
      if (res.ok) {
        const csv = (await res.text()).split("\n").slice(0, 80).join("\n");
        systemText += `\n\nبيانات فعلية حديثة من ملف Loop (تنسيق CSV، الأعمدة: ${dept.sheetColumns}):\n${csv}\n\nاستخدم هذه الأرقام الفعلية متى كانت ذات صلة، ولا تخترع أرقامًا أخرى تخالفها.`;
      } else {
        systemText += `\n\n(تعذر الوصول لملف البيانات هذه المرة — وضّح ذلك إن احتاجه السؤال بدل التخمين.)`;
      }
    } catch {
      systemText += `\n\n(تعذر الوصول لملف البيانات هذه المرة — وضّح ذلك إن احتاجه السؤال بدل التخمين.)`;
    }
  }

  if (deptId === "accounting") systemText += ledgerContextText();

  if (deptId === "marketing") {
    const media = await fetchOwnRecentMedia();
    if (media && media.length) {
      const summary = media.map((m) => `- ${m.timestamp}: "${cutText(m.caption, 100)}" — ${m.like_count ?? "?"} إعجاب، ${m.comments_count ?? "?"} تعليق (${m.permalink})`).join("\n");
      systemText += `\n\nآخر منشورات حساب Loop الفعلية على انستغرام (بيانات حية من Meta API):\n${summary}\n\nاستخدم هذه الأرقام الفعلية عند تقييم الأداء، ولا تخترع أرقامًا أخرى.`;
    } else if (META_TOKEN) {
      systemText += `\n\n(تعذر جلب بيانات انستغرام الحية هذه المرة — وضّح ذلك إن احتاجها السؤال.)`;
    }
  }

  if (deptId === "strategy") {
    // Fetch all competitors in parallel, and analyse each one's candidate
    // images in parallel too — sequential runs pushed this past the browser's
    // patience since every Apify call takes ~30-60s on its own.
    const failedAccounts = [];
    const profiles = (await Promise.all(
      getCompetitorUsernames().map(async (username) => {
        const p = await fetchCompetitorProfile(username);
        if (!p) { failedAccounts.push(username); return null; }

        const allMedia = p.media?.data || [];
        const posts = allMedia.slice(0, 5).map((m) => `  · ${m.timestamp}: "${cutText(m.caption, 90)}"`).join("\n");

        // Prefer posts that actually mention Umrah (these accounts also post other
        // travel types); fall back to the most recent images if none match.
        const umrahMedia = allMedia.filter((m) => m.media_type === "IMAGE" && m.media_url && isUmrahPost(m.caption));
        const candidates = (umrahMedia.length ? umrahMedia : allMedia.filter((m) => m.media_type === "IMAGE" && m.media_url)).slice(0, 3);

        const analyses = await Promise.all(
          candidates.map(async (m) => {
            const analysis = await analyzeImageForPricing(m.media_url, m.caption);
            return analysis ? `  · (${m.timestamp}): ${analysis}` : null;
          })
        );
        const reads = analyses.filter(Boolean);
        const priceBlock = reads.length ? `\nقراءة بصرية فعلية لآخر ${reads.length} منشور${umrahMedia.length ? " متعلق بالعمرة" : ""}:\n${reads.join("\n")}` : "";

        return `@${p.username} — ${p.followers_count ?? "؟"} متابع، ${p.media_count ?? "؟"} منشور\nآخر منشورات:\n${posts}${priceBlock}`;
      })
    )).filter(Boolean);

    if (profiles.length) {
      systemText += `\n\nبيانات حية الآن من حسابات المنافسين على انستغرام، بما فيها قراءة بصرية فعلية لمنشورات العمرة تحديدًا حين توفرت:\n${profiles.join("\n\n")}\n\nهذه بيانات لحظية حقيقية — استخدمها بدل اللقطة الثابتة القديمة إن وُجد تعارض بينهما.`;
    }
    if (failedAccounts.length && APIFY_TOKEN) {
      systemText += `\n\n(لديك وصول فعلي لحسابات المنافسين على انستغرام عبر Apify، لكن جلب هذه الحسابات فشل هذه المرة: ${failedAccounts.map((u) => `@${u} (${competitorErrors[u] || "سبب غير معروف"})`).join("، ")}. قل ذلك بوضوح ولا تقل إنه لا يوجد وصول لانستغرام، ولا تطلب من نواف تصوير المنشورات إلا إذا فشلت كل الحسابات.)`;
    }
  }

  try {
    const imgList = images ? (Array.isArray(images) ? images : [images]) : [];
    const content = imgList.length
      ? [
          ...imgList.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })),
          { type: "text", text: instruction || "افحص هذه الصور (فاتورة أو مستند) واستخرج ما تحتاجه لعملك منها." },
        ]
      : instruction;
    if (!WORKSPACE_TOOLS.length) {
      const res = await callClaude({ system: systemText, messages: [{ role: "user", content }] });
      return textOf(res.content) || "لا يوجد رد.";
    }
    // With the shared sheet / partner docs connected, a department can look
    // things up or record them before it answers (a few steps at most).
    let messages = [{ role: "user", content }];
    const sys = systemText + workspaceNote();
    for (let step = 0; step < 6; step++) {
      const res = await callClaude({ system: sys, messages, tools: WORKSPACE_TOOLS });
      const uses = (res.content || []).filter((b) => b.type === "tool_use");
      if (!uses.length) return textOf(res.content) || "لا يوجد رد.";
      messages = [...messages, { role: "assistant", content: res.content }];
      const results = [];
      for (const tu of uses) results.push({ type: "tool_result", tool_use_id: tu.id, content: await runWorkspaceTool(tu.name, tu.input, deptId) });
      messages = [...messages, { role: "user", content: results }];
    }
    const last = await callClaude({ system: sys + "\n\nاكتب ردك النهائي الآن بدون أدوات.", messages });
    return textOf(last.content) || "لا يوجد رد.";
  } catch (e) {
    notifyAgentError(dept.name, e);
    const ctx = agentCtx.getStore();
    if (ctx) ctx.failed = telegram.redact(e?.message || "تعذر الوصول للقسم");
    return "تعذر الوصول للقسم حاليًا.";

  }
}

function appendDeptLog(deptId, instruction, response) {
  if (!store.deptLogs[deptId]) store.deptLogs[deptId] = [];
  store.deptLogs[deptId].push({ instruction, response, ts: Date.now() });
  saveStore(store);
}

// Trimming to the last N messages can accidentally cut right between an
// assistant's tool_use and the user-role tool_result that must immediately
// follow it — Claude rejects a tool_result with no matching tool_use before
// it. Drop any such orphaned leading tool_result after slicing.
function trimMessages(messages, maxCount) {
  let trimmed = messages.slice(-maxCount);
  while (trimmed.length && Array.isArray(trimmed[0].content) && trimmed[0].content.some((b) => b.type === "tool_result")) {
    trimmed = trimmed.slice(1);
  }
  return trimmed;
}

// `images` holds attachments as { mediaType, data(base64) } — images or PDFs.
// `opts.onDelegate(names)` is told which departments each round is handed to.
function runGM(userText, displayText, images, opts = {}) {
  return withAgent("gm", displayText || userText || "مرفق", () => runGMCore(userText, displayText, images, opts), (r) => r?.reply);
}

const attachmentBlock = (f) => f.mediaType === "application/pdf"
  ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data } }
  : { type: "image", source: { type: "base64", media_type: f.mediaType, data: f.data } };

async function runGMCore(userText, displayText, images, opts = {}) {
  const imgList = images ? (Array.isArray(images) ? images : [images]) : [];
  const userContent = imgList.length
    ? [
        ...imgList.map(attachmentBlock),
        { type: "text", text: userText || "صف هذه المرفقات ووضّح لي ما تفهمه منها، واسألني إن احتجت توضيحًا." },
      ]
    : userText;
  let messages = [...trimMessages(store.gmMessages, 16), { role: "user", content: userContent }];
  let finalText = null;
  let consultedAll = [];
  const invoicesMade = [];
  const ledgerDraftsMade = [];

  // Today's already-prepared material, so asking "what's the briefing?" from a
  // second device returns what was actually sent this morning instead of
  // silently regenerating a different one.
  let system = GM_SYSTEM + APPROVAL_RULE + LEDGER_RULE + workspaceNote();
  system += `\n\nتاريخ اليوم بصيغة YYYY-M-D هو: ${todayKey()}. إذا سألك نواف عن يوم سابق (أمس، الأسبوع اللي فات، أو تاريخ محدد)، احسب التاريخ المطلوب بصيغة YYYY-M-D واستخدم أداة get_archived_day لجلبه — لا تعتمد على ذاكرتك من المحادثة الحالية وحدها لأيام سابقة.`;
  const ready = [];
  if (store.dailyBriefing?.day === todayKey()) {
    ready.push(`إحاطة اليوم الصباحية التي كتبتَها بالفعل هذا الصباح:\n${store.dailyBriefing.text}`);
  }
  if (store.competitorReport?.day === todayKey()) {
    ready.push(`تقرير المنافسين الذي أعدّه قسم الاستراتيجية هذا الصباح:\n${store.competitorReport.text}`);
  }
  if (ready.length) {
    system += `\n\n${ready.join("\n\n")}\n\nإن سألك نواف عن إحاطة اليوم أو عن تقرير المنافسين، أعطه ما هو مذكور أعلاه كما هو (فهو ما استلمه فعلًا هذا الصباح) بدل توليد نسخة جديدة مختلفة، إلا إن طلب صراحة تحديثها أو إعادة توليدها.`;
  }

  // Respect the "enabled" toggles from Settings — a department switched off
  // there simply isn't offered to the GM as a tool this turn.
  const enabled = store.settings?.enabled || {};
  const activeTools = TOOLS.filter((t) => {
    const deptId = t.name.startsWith("consult_") ? t.name.replace("consult_", "") : null;
    return !deptId || enabled[deptId] !== false;
  }).concat(WORKSPACE_TOOLS);

  // a sheet task can take several steps (read the tab, then write), so allow more rounds
  for (let round = 0; round < 6 && finalText === null; round++) {
    const res = await callClaude({ system, messages, tools: activeTools });
    const content = res.content || [];
    const toolUses = content.filter((b) => b.type === "tool_use");
    messages = [...messages, { role: "assistant", content }];

    if (toolUses.length === 0) { finalText = textOf(content) || "تم."; break; }

    // Departments consulted in the same turn work in parallel instead of one
    // after another — the slowest part of a reply used to be this queue.
    const deptCalls = new Map();
    for (const tu of toolUses) {
      if (!tu.name.startsWith("consult_")) continue;
      const consultedId = tu.name.replace("consult_", "");
      // a cut-off or empty tool call: don't send the department an empty
      // request (the API rejects it); tell the GM so it can ask again.
      if (!String(tu.input?.instruction || "").trim()) {
        deptCalls.set(tu.id, Promise.resolve(`لم يصل لـ${DEPTS[consultedId]?.name || consultedId} أي طلب (وصلت الاستشارة فارغة). أعد استشارته مع سؤال أو أمر واضح إن كنت تحتاجه.`));
        continue;
      }
      officeEmit("delegate", { from: "gm", to: consultedId, text: shortText(tu.input?.instruction, 60) });
      officeLog("gm", `حوّل مهمة لـ${DEPTS[consultedId]?.name || consultedId}`);
      deptCalls.set(tu.id, callDepartment(consultedId, tu.input?.instruction || "")
        .catch((e) => {
          notifyAgentError(DEPTS[consultedId]?.name || consultedId, e);
          return `تعذّر الوصول للقسم: ${e.message}`;
        }));
    }
    if (deptCalls.size && opts.onDelegate) {
      opts.onDelegate(toolUses.filter((tu) => deptCalls.has(tu.id)).map((tu) => DEPTS[tu.name.replace("consult_", "")]?.name || tu.name));
    }

    const toolResults = [];
    for (const tu of toolUses) {
      let responseText;
      if (WORKSPACE_TOOL_NAMES.has(tu.name)) {
        responseText = await runWorkspaceTool(tu.name, tu.input, "gm");
      } else if (tu.name === "create_invoice") {
        responseText = createInvoiceFromTool(tu.input || {}, invoicesMade);
      } else if (tu.name === "ledger_summary" || tu.name === "ledger_list") {
        const q = tu.input || {};
        const range = Ledger.rangeFor(q.period || "all", Ledger.todayUAE(), { from: q.from, to: q.to });
        const cat = Ledger.CATS.includes(q.cat) ? q.cat : null;
        const notReady = ledgerReady ? "" : "\n(تنبيه: سجل المدفوعات لم يُحمّل بالكامل بعد، فقد تكون الأرقام ناقصة.)";
        responseText = (tu.name === "ledger_summary"
          ? Ledger.summaryText(store.payments || [], { ...range, cat })
          : Ledger.listText(store.payments || [], { ...range, cat, limit: Number(q.limit) || 15 })) + notReady;
      } else if (tu.name === "propose_ledger_entry") {
        const made = createLedgerDraft(tu.input || {}, { source: "gm" });
        if (made.errors) {
          responseText = `لم تُجهّز الدفعة: ${made.errors.join(" ")}`;
        } else {
          const e = made.draft.entry;
          ledgerDraftsMade.push({ id: made.draft.id, ...e });
          responseText = `جُهّزت الدفعة "${e.title}" بمبلغ ${e.amount} د.إ بتاريخ ${e.date}، وهي بانتظار تأكيد نواف بالزر (في تيليجرام أو تحت ردّك في اللوحة). لم تُسجّل بعد — لا تقل إنها سُجّلت.`;
        }
      } else if (tu.name === "get_archived_day") {
        const date = (tu.input?.date || "").trim();
        const day = store.archive?.[date];
        if (!day) {
          responseText = `لا يوجد أرشيف محفوظ لتاريخ ${date}. الأرشيف يبدأ من اليوم الذي فُعّل فيه هذا النظام؛ أي تاريخ قبل ذلك غير متاح.`;
        } else {
          const parts = [];
          if (day.dailyBriefing) parts.push(`إحاطة الصباح (${date}):\n${day.dailyBriefing.text}`);
          if (day.competitorReport) parts.push(`تقرير المنافسين (${date}):\n${day.competitorReport.text}`);
          if (day.secretaryBriefing) parts.push(`الإحاطة الشخصية (${date}):\n${day.secretaryBriefing.text}`);
          responseText = parts.join("\n\n---\n\n");
        }
      } else if (tu.name === "record_price_point") {
        const { ourAvg, competitorAvg } = tu.input || {};
        if (typeof ourAvg !== "number" || typeof competitorAvg !== "number") {
          responseText = "لم يتم التسجيل — يلزم تمرير ourAvg و competitorAvg كأرقام صالحة.";
        } else {
          if (!store.priceHistory) store.priceHistory = [];
          const key = monthKey();
          const point = { month: key, ourAvg, competitorAvg, ts: Date.now() };
          const idx = store.priceHistory.findIndex((p) => p.month === key);
          if (idx >= 0) store.priceHistory[idx] = point; else store.priceHistory.push(point);
          store.priceHistory.sort((a, b) => a.month.localeCompare(b.month));
          saveStore(store);
          responseText = `تم تسجيل نقطة شهر ${key}: سعرنا ${ourAvg}، متوسط المنافسين ${competitorAvg}.`;
        }
      } else if (tu.name === "send_email") {
        const { to, subject, body } = tu.input || {};
        if (!to || !subject || !body) {
          responseText = "لم يُرسل البريد — الحقول to وsubject وbody مطلوبة كلها.";
        } else {
          const result = await sendEmail({ to, subject, body });
          responseText = result.message;
        }
      } else if (tu.name === "check_email") {
        try {
          const emails = await fetchRecentEmails(tu.input?.count || 10);
          responseText = emails.length
            ? emails.map((m) => `- من: ${m.from} | الموضوع: ${m.subject} | ${new Date(m.receivedAt).toLocaleString("ar-AE")}\n  ${m.preview}`).join("\n\n")
            : "لا توجد رسائل حديثة.";
        } catch (e) {
          responseText = `تعذر الوصول للبريد: ${e.message}`;
        }
      } else if (tu.name === "check_supplier_offers") {
        try {
          responseText = await checkSupplierOffers(tu.input?.question);
        } catch (e) {
          responseText = `تعذر الوصول لمجلد الموردين: ${e.message}`;
        }
      } else if (tu.name === "propose_approval") {
        const { title, why, meta, from, amount, payee, cat } = tu.input || {};
        if (!title || !why) {
          responseText = "لم يُسجّل الاقتراح — title وwhy مطلوبان.";
        } else {
          createApproval({ title, why, meta, from, payment: Number(amount) > 0 ? { amount, payee, cat } : null });
          responseText = `تم تسجيل الاقتراح وهو بانتظار موافقتك الآن: "${title}".`;
        }
      } else if (tu.name === "upsert_customer") {
        const { id, name, source, stage, notes } = tu.input || {};
        if (!store.customers) store.customers = [];
        if (id) {
          const c = store.customers.find((x) => x.id === id);
          if (!c) {
            responseText = `لم يُعثر على عميل بمعرّف ${id}.`;
          } else {
            if (name) c.name = name;
            if (source) c.source = source;
            if (stage) c.stage = stage;
            if (notes) c.notes = notes;
            c.lastContact = todayISO();
            saveStore(store);
            responseText = `تم تحديث بيانات ${c.name} (المرحلة: ${c.stage}).`;
          }
        } else if (!name) {
          responseText = "لم يُسجَّل — اسم العميل مطلوب.";
        } else {
          const customer = { id: "c" + Date.now(), name, source: source || "", stage: stage || "new", lastContact: todayISO(), notes: notes || "", createdAt: todayISO() };
          store.customers.unshift(customer);
          saveStore(store);
          responseText = `تم تسجيل عميل جديد: ${name} (${customer.stage}). المعرّف: ${customer.id}`;
        }
      } else if (tu.name === "list_stale_customers") {
        const stale = getStaleCustomers(tu.input?.days || 3);
        responseText = stale.length
          ? stale.map((c) => `- ${c.name} (${c.stage === "quoted" ? "أُرسل له عرض" : "جديد"}) — آخر تواصل: ${c.lastContact}${c.notes ? ` — ${c.notes}` : ""}`).join("\n")
          : "لا يوجد عملاء متأخرو المتابعة حاليًا.";
      } else if (tu.name === "get_customer") {
        const { id, name } = tu.input || {};
        const c = (store.customers || []).find((x) => (id && x.id === id) || (name && x.name === name));
        responseText = c
          ? `الاسم: ${c.name}\nالمصدر: ${c.source || "غير محدد"}\nالمرحلة: ${c.stage}\nآخر تواصل: ${c.lastContact}\nملاحظات: ${c.notes || "لا يوجد"}\nالمعرّف: ${c.id}`
          : "لم يُعثر على عميل بهذا الاسم أو المعرّف.";
      } else if (tu.name === "record_booking") {
        const { customerName, customerId, package: pkg, amount, paid, tripStartDate, tripEndDate } = tu.input || {};
        if (!customerName || !amount) {
          responseText = "لم يُسجَّل الحجز — customerName وamount مطلوبان.";
        } else {
          if (!store.bookings) store.bookings = [];
          const booking = {
            id: "bk" + Date.now(), customerName, customerId: customerId || null, package: canonicalPackage(pkg),
            amount: Number(amount), paid: Number(paid) || 0, date: todayISO(), notes: "",
            tripStartDate: tripStartDate || null, tripEndDate: tripEndDate || null,
            feedbackRequested: false, docs: { passport: false, photo: false, visa: false },
          };
          store.bookings.unshift(booking);
          if (customerId) {
            const c = store.customers?.find((x) => x.id === customerId);
            if (c) { c.stage = "booked"; c.lastContact = todayISO(); }
          }
          saveStore(store);
          const owedNow = Number(amount) - (Number(paid) || 0);
          responseText = `تم تسجيل حجز بقيمة ${amount} د.إ لـ${customerName} (باقة: ${booking.package || "—"}).${owedNow > 0 ? ` المتبقي عليه: ${owedNow} د.إ.` : " مدفوع بالكامل."}${tripEndDate ? ` تاريخ انتهاء الرحلة: ${tripEndDate}.` : ""} المعرّف: ${booking.id}`;
        }
      } else if (tu.name === "update_booking_docs") {
        const { bookingId, passport, photo, visa } = tu.input || {};
        const bk = (store.bookings || []).find((b) => b.id === bookingId);
        if (!bk) {
          responseText = "لم يُعثر على حجز بهذا المعرّف.";
        } else {
          if (!bk.docs) bk.docs = { passport: false, photo: false, visa: false };
          if (passport !== undefined) bk.docs.passport = !!passport;
          if (photo !== undefined) bk.docs.photo = !!photo;
          if (visa !== undefined) bk.docs.visa = !!visa;
          saveStore(store);
          const missing = Object.entries(bk.docs).filter(([, v]) => !v).map(([k]) => k);
          responseText = `تم التحديث. ${bk.customerName}: ${missing.length ? "ناقص — " + missing.join("، ") : "كل المستندات مكتملة ✅"}`;
        }
      } else if (tu.name === "record_customer_payment") {
        const { bookingId, customerName, amount: got } = tu.input || {};
        const bk = (store.bookings || []).find((b) => (bookingId && b.id === bookingId) || (!bookingId && customerName && b.customerName === customerName));
        if (!bk || typeof got !== "number") {
          responseText = "لم يُسجَّل — لم يُعثر على الحجز أو المبلغ غير صالح.";
        } else {
          bk.paid = (typeof bk.paid === "number" ? bk.paid : 0) + got;
          saveStore(store);
          const left = Number(bk.amount || 0) - bk.paid;
          responseText = `تم تسجيل ${got} د.إ من ${bk.customerName}. المدفوع: ${bk.paid} من ${bk.amount} د.إ.${left > 0 ? ` الباقي: ${left} د.إ.` : " الحجز مدفوع بالكامل ✅"}`;
        }
      } else if (tu.name === "check_bookings_status") {
        const missing = getBookingsMissingDocs();
        const followups = getPostTripFollowups();
        const parts = [];
        if (missing.length) parts.push("مستندات ناقصة قبل السفر:\n" + missing.map((b) => `- ${b.customerName} (سفر ${b.tripStartDate}): ناقص ${Object.entries(b.docs).filter(([, v]) => !v).map(([k]) => k).join("، ")}`).join("\n"));
        if (followups.length) parts.push("عملاء يُقترح طلب تقييمهم:\n" + followups.map((b) => `- ${b.customerName} (${b.package || "—"})`).join("\n"));
        const owed = getOutstandingBookings();
        if (owed.length) parts.push("مبالغ مستحقة على العملاء:\n" + owed.map((b) => `- ${b.customerName} (${b.package || "—"}): باقي ${b.remaining} د.إ من ${b.amount}${b.tripStartDate ? `، السفر ${b.tripStartDate}` : ""}`).join("\n"));
        responseText = parts.length ? parts.join("\n\n") : "لا يوجد شي يحتاج انتباه بالحجوزات حاليًا.";
      } else if (tu.name === "build_custom_package") {
        try {
          responseText = await buildCustomPackage(tu.input || {});
        } catch (e) {
          responseText = `تعذر بناء العرض: ${e.message}`;
        }
      } else {
        const deptId = tu.name.replace("consult_", "");
        const instruction = tu.input?.instruction || "";
        responseText = await (deptCalls.get(tu.id) || callDepartment(deptId, instruction));
        if (String(instruction).trim()) {
          appendDeptLog(deptId, instruction, responseText);
          consultedAll.push(deptId);
        }
      }
      toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: responseText });
    }
    messages = [...messages, { role: "user", content: toolResults }];
  }

  // Keep the image out of persisted history — it already did its job this
  // turn, and re-sending it on every future request would bloat storage and
  // the context sent to Claude for no benefit.
  store.gmMessages = trimMessages(messages, 16).map((m) => {
    if (!Array.isArray(m.content)) return m;
    return { ...m, content: m.content.map((b) => (b.type === "image" ? { type: "text", text: "[صورة أرسلها نواف سابقًا]" } : b.type === "document" ? { type: "text", text: "[ملف PDF أرسله نواف سابقًا]" } : b)) };
  });
  const reply = finalText || "تم تنفيذ طلبك.";
  const depts = [...new Set(consultedAll)];
  store.gmDisplayLog.push({ role: "user", text: displayText || userText || "📎 صورة", ts: Date.now() });
  store.gmDisplayLog.push({ role: "gm", text: reply, depts, ts: Date.now(), ...(invoicesMade.length ? { invoices: invoicesMade } : {}), ...(ledgerDraftsMade.length ? { ledgerDrafts: ledgerDraftsMade } : {}) });
  store.gmDisplayLog = store.gmDisplayLog.slice(-100);
  saveStore(store);
  return { reply, depts, invoices: invoicesMade, ledgerDrafts: ledgerDraftsMade };
}

// create_invoice: checked and totalled by plain code (invoices.js), kept in
// the store, and shown to Nawaf as a button under the GM's reply.
function createInvoiceFromTool(input, made) {
  if (!store.invoices) store.invoices = [];
  const company = store.settings?.company || {};
  const { invoice, errors } = buildInvoice(input, {
    company,
    existingNumbers: store.invoices.map((x) => x.number),
    nextSeq: (store.invoiceSeq || 0) + 1,
  });
  if (errors) return `لم تُنشأ الفاتورة:\n- ${errors.join("\n- ")}`;
  if (input.replace) store.invoices = store.invoices.filter((x) => x.number !== invoice.number);
  store.invoices.push(invoice);
  store.invoices = store.invoices.slice(-500);
  const n = parseInt(invoice.number, 10);
  if (Number.isFinite(n) && n > (store.invoiceSeq || 0)) store.invoiceSeq = n;
  // Loop's own details (TRN, address, bank…) are kept for the next invoices.
  const { name, nameAr, country, phone, ...given } = invoice.company;
  if (JSON.stringify({ ...company, ...given }) !== JSON.stringify(company)) {
    store.settings = store.settings || {};
    store.settings.company = { ...company, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v)) };
  }
  saveStore(store);
  made.push({ id: invoice.id, number: invoice.number, customer: invoice.customer.name, total: invoice.total, currency: invoice.currency });
  return `تم إنشاء ${invoice.title} رقم ${invoice.number} للعميل ${invoice.customer.name}: المجموع ${invoice.subtotal}، الضريبة (${invoice.vatRate}%) ${invoice.vat}، الإجمالي ${invoice.total} ${invoice.currency}${invoice.company.trn ? ` — الرقم الضريبي للشركة ${invoice.company.trn}` : " — بدون رقم ضريبي للشركة"}. زر «فتح الفاتورة / تحميل PDF» يظهر لنواف تحت ردّك تلقائيًا، فلا تكتب رابطًا ولا تقل إنك لا تستطيع إنشاء PDF. اذكر له الأرقام باختصار.`;
}

// ---------------------------------------------------------------------------
// Monthly price-comparison chart — one data point per month: our average
// Umrah package price (computed directly from the pricing sheet) vs the
// average competitor Umrah price (asked from the strategy department, based
// on whatever competitor data it currently has).
// ---------------------------------------------------------------------------
function parseCsvLine(line) {
  const cells = [];
  let cur = "", inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (ch === "," && !inQuotes) { cells.push(cur); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur);
  return cells;
}

async function computeOwnUmrahAveragePrice() {
  const res = await fetchWithTimeout(DEPTS.finance.sheetUrl);
  if (!res.ok) throw new Error("تعذر قراءة شيت الأسعار");
  const lines = (await res.text()).split("\n").filter((l) => l.trim());
  if (lines.length < 2) throw new Error("الشيت فارغ");
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const typeIdx = header.findIndex((h) => h === "Type");
  const priceIdx = header.findIndex((h) => h.includes("سعر شخصين"));
  if (typeIdx === -1 || priceIdx === -1) throw new Error("تعذر إيجاد أعمدة النوع أو السعر بالشيت");

  const prices = [];
  for (const line of lines.slice(1)) {
    const cells = parseCsvLine(line);
    const type = (cells[typeIdx] || "").trim();
    if (!type.includes("عمرة")) continue;
    const price = parseFloat((cells[priceIdx] || "").replace(/[^\d.]/g, ""));
    if (!isNaN(price) && price > 0) prices.push(price);
  }
  if (!prices.length) throw new Error("لا توجد باقات عمرة مسعّرة بالشيت حاليًا");
  return prices.reduce((a, b) => a + b, 0) / prices.length;
}

async function computeCompetitorUmrahAveragePrice() {
  const reply = await callDepartment(
    "strategy",
    "بناءً على أحدث بيانات المنافسين المتوفرة لديك (منشوراتهم وقراءة الأسعار من صورهم)، ما هو متوسط سعر باقة عمرة للشخص الواحد بالدرهم الإماراتي عند المنافسين حاليًا؟ أجب برقم واحد فقط بدون أي نص أو رمز عملة أو شرح، مثال: 2150"
  );
  const match = (reply || "").match(/[\d,]+(\.\d+)?/);
  if (!match) return null;
  const num = parseFloat(match[0].replace(/,/g, ""));
  return isNaN(num) ? null : num;
}

function monthKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Periodic financial reports — grounded in the one dataset we actually track
// as structured numbers (store.payments, real recorded expenses), combined
// with the finance/sales/accounting departments' qualitative read on revenue
// and the most profitable package, since we don't have a hard bookings/
// revenue ledger to compute that part deterministically.
// ---------------------------------------------------------------------------
const EXPENSE_CAT_LABELS = Ledger.CAT_LABELS;
// Payments are added up in fils, so totals don't pick up floating-point dust.
const sumPayments = (list) => Ledger.fromFils((list || []).reduce((s, p) => s + (Number.isInteger(p.amountFils) ? p.amountFils : Ledger.toFils(p.amount) || 0), 0));

function computeExpenseSummary(periodDays) {
  const cutoff = Date.now() - periodDays * 86400000;
  const inPeriod = (store.payments || []).filter((p) => new Date(p.date).getTime() >= cutoff);
  const total = sumPayments(inPeriod);
  const byCat = {};
  for (const k of new Set(inPeriod.map((p) => p.cat))) byCat[k] = sumPayments(inPeriod.filter((p) => p.cat === k));
  const topCats = Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 3);
  return { total, count: inPeriod.length, topCats };
}

// Recomputes this calendar month's spend against the configured limit and
// alerts once per month when it's crossed (not on every payment after that).
function checkBudgetAfterPayment() {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const used = sumPayments((store.payments || []).filter((p) => new Date(p.date).getTime() >= monthStart));
  if (!store.settings) store.settings = { ...DEFAULT_SETTINGS };
  store.settings.budget = { ...store.settings.budget, used };
  const limit = store.settings.budget?.limit || 0;
  const monthKeyNow = `${now.getFullYear()}-${now.getMonth() + 1}`;
  if (limit > 0 && used >= limit && store.settings.budgetAlertSentForMonth !== monthKeyNow) {
    store.settings.budgetAlertSentForMonth = monthKeyNow;
    sendPushToAll("⚠️ تجاوزنا حد الميزانية الشهري", `المصروف حتى الآن: ${used} د.إ من أصل ${limit} د.إ`).catch(() => {});
  }
}

function computeRangeTotals(startDaysAgo, endDaysAgo) {
  const start = Date.now() - startDaysAgo * 86400000;
  const end = Date.now() - endDaysAgo * 86400000;
  const inRange = (arr) => (arr || []).filter((x) => { const t = new Date(x.date).getTime(); return t >= start && t < end; });
  const expenses = sumPayments(inRange(store.payments));
  const revenue = inRange(store.bookings).reduce((s, b) => s + Number(b.amount || 0), 0);
  return { expenses, revenue };
}

async function generatePeriodicReport(period) {
  const isWeekly = period === "weekly";
  const days = isWeekly ? 7 : 30;
  const summary = computeExpenseSummary(days);
  const revenue = computeRevenueSummary(days);
  const expenseText = summary.count
    ? `إجمالي المصاريف المسجّلة فعليًا بسجل المدفوعات خلال ${isWeekly ? "الأسبوع" : "الشهر"} الماضي: ${summary.total} د.إ عبر ${summary.count} دفعة. أكبر الفئات: ${summary.topCats.map(([k, v]) => `${EXPENSE_CAT_LABELS[k] || k} (${v} د.إ)`).join("، ")}.`
    : "لا توجد مصاريف مسجّلة بسجل المدفوعات خلال هذه الفترة.";
  const revenueText = revenue.count
    ? `إجمالي الإيرادات المسجّلة فعليًا بسجل الحجوزات لنفس الفترة: ${revenue.total} د.إ عبر ${revenue.count} حجز. صافي الربح التقريبي (إيرادات - مصاريف): ${revenue.total - summary.total} د.إ.`
    : "لا توجد حجوزات مسجّلة بسجل الإيرادات خلال هذه الفترة — إن وُجدت حجوزات فعلية لم تُسجَّل بعد، وضّح ذلك بدل افتراض عدم وجودها.";

  // Month-over-month (or week-over-week) comparison against the prior period.
  const prev = computeRangeTotals(days * 2, days);
  const comparisonText = `للمقارنة، الفترة السابقة مباشرة (${isWeekly ? "الأسبوع" : "الشهر"} الذي قبله): مصاريف ${prev.expenses} د.إ، إيرادات ${prev.revenue} د.إ. التغيّر بالمصاريف: ${summary.total - prev.expenses >= 0 ? "+" : ""}${summary.total - prev.expenses} د.إ. التغيّر بالإيرادات: ${revenue.total - prev.revenue >= 0 ? "+" : ""}${revenue.total - prev.revenue} د.إ.`;

  const prompt = `أعدّ تقريرًا ${isWeekly ? "أسبوعيًا" : "شهريًا"} ماليًا تنفيذيًا لنواف. استشر القسم المالي والمبيعات والمحاسبة حسب الحاجة لتقييم الباقة الأكثر ربحية خلال هذه الفترة. هذه الأرقام الفعلية المسجّلة لدينا — استخدمها كما هي حرفيًا، لا تخترع أرقامًا أخرى:\n${expenseText}\n${revenueText}\n${comparisonText}\nعلّق على اتجاه الأداء (تحسّن أم تراجع) بناءً على المقارنة، واختم بتوصية عملية واحدة.`;

  const result = await runGM(prompt, isWeekly ? "التقرير المالي الأسبوعي" : "التقرير المالي الشهري");
  const report = {
    text: result.reply, depts: result.depts,
    expenseSummary: { total: summary.total, count: summary.count },
    revenueSummary: { total: revenue.total, count: revenue.count },
    previousPeriod: prev,
    ts: Date.now(), day: todayKey(),
  };
  if (!store.periodicReports) store.periodicReports = { weekly: null, monthly: null };
  store.periodicReports[period] = report;
  archiveEntry(isWeekly ? "weeklyReport" : "monthlyReport", report);
  saveStore(store);
  return report;
}

// Seasonal/demand forecast — asks Strategy to look ahead at upcoming travel
// seasons (Ramadan, Hajj, school holidays, UAE holidays) and recommend when
// to push campaigns or offers.
async function generateSeasonalForecast() {
  const reply = await callDepartment(
    "strategy",
    "أعدّ توقعًا موسميًا للأشهر الثلاثة القادمة: اذكر أي مواسم أو مناسبات مهمة قادمة تؤثر على سوق السفر والعمرة في الإمارات (رمضان، الحج، الإجازات المدرسية، الأعياد، إلخ)، ومتى الأنسب نبدأ حملات تسويقية أو نطلق عروضًا لكل مناسبة. كن عمليًا ومحددًا بالتوقيت."
  );
  const forecast = { text: reply, ts: Date.now(), day: todayKey() };
  store.seasonalForecast = forecast;
  archiveEntry("seasonalForecast", forecast);
  saveStore(store);
  return forecast;
}

// Ready-to-post Instagram content — grounded in whatever seasonal and
// competitor context is already on hand from the same week's other reports,
// so suggestions aren't made in a vacuum.
async function generateMarketingContent() {
  let instruction = "اقترح ٢-٣ أفكار منشورات انستغرام جاهزة للنشر هذا الأسبوع، بالتنسيق المحدد (فكرة المنشور، الكابشن، الهاشتاقات، التوقيت الأنسب).";
  if (store.seasonalForecast) {
    instruction += `\n\nهذا التوقع الموسمي الحالي من قسم الاستراتيجية، استخدمه لاختيار مواضيع مناسبة للتوقيت:\n${store.seasonalForecast.text}`;
  }
  if (store.competitorReport?.day === todayKey()) {
    instruction += `\n\nوهذا تقرير المنافسين لهذا الصباح، للمقارنة إن كان مفيدًا:\n${store.competitorReport.text}`;
  }
  const reply = await callDepartment("marketing", instruction);
  const content = { text: reply, ts: Date.now(), day: todayKey() };
  store.marketingContent = content;
  archiveEntry("marketingContent", content);
  saveStore(store);
  return content;
}

async function generateMonthlyPricePoint() {
  // The GM performs this itself — consults finance and strategy for real
  // numbers, then records them via the record_price_point tool — instead of
  // the server silently computing it behind the scenes.
  const result = await runGM(
    "سجّل نقطة بيانات هذا الشهر لرسم مقارنة أسعار العمرة. استشر القسم المالي ليعطيك متوسط سعر باقاتنا للعمرة للشخص الواحد هذا الشهر، واستشر قسم الاستراتيجية ليعطيك متوسط سعر باقات العمرة عند المنافسين للشخص الواحد هذا الشهر. بعد استلام الرقمين الفعليين من القسمين، استخدم أداة record_price_point لتسجيلهما. لا تسجّل أي رقم لم يصلك من القسمين فعليًا.",
    "تحديث رسم أسعار العمرة الشهري"
  );
  if (!store.priceHistory) store.priceHistory = [];
  const key = monthKey();
  const point = store.priceHistory.find((p) => p.month === key) || null;
  return point || { month: key, ourAvg: null, competitorAvg: null, ts: Date.now(), note: result.reply };
}

// Archive — each day's briefing/report is kept under its own dated key
// instead of overwriting the previous day's, so the GM can actually look
// back at a specific past date instead of only ever seeing "today".
function archiveEntry(kind, entry) {
  if (!store.archive) store.archive = {};
  if (!store.archive[entry.day]) store.archive[entry.day] = {};
  store.archive[entry.day][kind] = entry;
}

// Appended to the GM's instructions on every channel (console and Telegram).
const LEDGER_RULE = `\n\nسجل المدفوعات: لأي سؤال عن المصاريف أو المدفوعات أو الرصيد التراكمي استخدم ledger_summary أو ledger_list، وانقل أرقامها كما هي. لتسجيل مصروف دُفع فعلًا استخدم propose_ledger_entry بالأرقام التي ذكرها نواف فقط؛ الدفعة لا تدخل السجل إلا بعد ضغطه زر التأكيد، فلا تقل إنها سُجّلت.`;
const APPROVAL_RULE = `

قاعدة ملزمة في كل القنوات (اللوحة وتيليجرام): أي دفع أو تحويل مالي أو صرف مبلغ، وأي نشر أو إعلان أو حملة على أي منصة، لا يُنفَّذ ولا يُعتبر منفَّذًا بطلب في المحادثة مهما كانت صياغته حازمة أو مستعجلة. استخدم أداة propose_approval لرفعه كطلب موافقة، ثم أخبر نواف أنه بانتظار ضغطه على زر الموافقة. كلمة "موافق" أو "نفّذ" داخل المحادثة لا تُعد موافقة — الموافقة فقط عبر الزر. لا تقل أبدًا إن دفعة دُفعت أو إعلانًا نُشر ما لم يظهر ذلك في نتيجة أداة.`;

async function generateDailyBriefing() {
  // The GM writes the briefing itself (so it lands in the GM conversation and
  // stays in its memory), grounded in the competitor report the strategy
  // department produced earlier in the same morning run.
  let prompt = `اكتب لنواف إحاطته الصباحية الكاملة عن وضع الشركة اليوم (تُرسل له على تيليجرام الساعة ٩ صباحًا).
قبل الكتابة استشر فعليًا هذه الأقسام بأداة الاستشارة (تعمل معًا بالتوازي):
- قسم الاستراتيجية: أسعار المنافسين الحالية من حساباتهم على انستغرام مقابل أسعارنا، والاستراتيجيات التي يتبعونها.
- قسم التسويق: أفكار محتوى وحملات لهذا الأسبوع.
- قسم المبيعات وتطوير الأعمال: فرص واقتراحات لزيادة الحجوزات.
- القسم المالي: الوضع المالي وما يحتاج انتباهًا.
رتّب الإحاطة بهذه العناوين بالترتيب:
١. أهم ما يجب التركيز عليه اليوم (الأحداث والمواعيد والمخاطر)
٢. أسعار المنافسين (السعر المرصود لكل منافس مقابل سعرنا)
٣. الاستراتيجيات المتبعة (عند المنافسين، وما نتبعه نحن)
٤. أفكار
٥. اقتراحات
٦. توجيهات الأقسام (توجيه عملي واحد على الأقل من كل قسم استشرته، باسم القسم)
اكتب الأرقام كما وصلتك فقط. إن تعذّر الحصول على معلومة فاذكر ذلك بوضوح تحت عنوانها بدل التخمين أو حذف العنوان.
إن كان بريده الإلكتروني مربوطًا، تحقق منه بأداة check_email وأبرز أي عرض أو إعلان مهم وصل من شركات نتعامل معها. تحقق أيضًا من مجلد مستندات الموردين بأداة check_supplier_offers إن كان متاحًا، وأبرز أي عرض جديد يستحق الانتباه.`;
  if (store.competitorReport?.day === todayKey()) {
    prompt += `\n\nهذا تقرير المنافسين الذي أعدّه قسم الاستراتيجية صباح اليوم — ادمج أهم ما فيه في إحاطتك بصفتك مطّلعًا عليه، ولا تكرره حرفيًا:\n${store.competitorReport.text}`;
  }

  const staleCustomers = getStaleCustomers(3);
  if (staleCustomers.length) {
    prompt += `\n\nهؤلاء عملاء محتملون لم يُتابَعوا منذ 3 أيام أو أكثر — نبّه نواف إليهم في الإحاطة:\n${staleCustomers.map((c) => `- ${c.name} (${c.stage})، آخر تواصل: ${c.lastContact}`).join("\n")}`;
  }

  const dueReminders = getUpcomingPaymentReminders();
  if (dueReminders.length) {
    prompt += `\n\nهذه دفعات دورية مستحقة خلال الأيام القادمة — نبّه نواف إليها في الإحاطة:\n${dueReminders.map((r) => `- ${r.title} (${r.payee || "—"}): ${r.amount} د.إ، يوم ${r.dueDayOfMonth} من الشهر`).join("\n")}`;
    markPaymentsReminded(dueReminders);
  }

  const followups = getPostTripFollowups();
  if (followups.length) {
    prompt += `\n\nهؤلاء عملاء انتهت رحلتهم مؤخرًا — اقترح لنواف طلب تقييم أو رأيهم بالتجربة:\n${followups.map((b) => `- ${b.customerName} (${b.package || "—"})، انتهت الرحلة: ${b.tripEndDate}`).join("\n")}`;
    followups.forEach((b) => { b.feedbackRequested = true; });
    saveStore(store);
  }

  const missingDocs = getBookingsMissingDocs();
  if (missingDocs.length) {
    prompt += `\n\nهؤلاء عملاء يسافرون خلال أسبوع ولديهم مستندات ناقصة — نبّه نواف إليها:\n${missingDocs.map((b) => `- ${b.customerName} (سفر ${b.tripStartDate}): ناقص ${Object.entries(b.docs).filter(([, v]) => !v).map(([k]) => k).join("، ")}`).join("\n")}`;
  }

  const owedSoon = getOutstandingBookings().filter((b) => {
    if (!b.tripStartDate) return false;
    const d = (new Date(b.tripStartDate).getTime() - Date.now()) / 86400000;
    return d >= 0 && d <= 14;
  });
  if (owedSoon.length) {
    prompt += `\n\nهؤلاء عملاء يسافرون خلال أسبوعين وما زال عليهم مبالغ — نبّه نواف إليها:\n${owedSoon.map((b) => `- ${b.customerName} (سفر ${b.tripStartDate}): باقي ${b.remaining} د.إ`).join("\n")}`;
  }

  const result = await runGM(prompt, "إحاطة الصباح");
  store.dailyBriefing = { text: result.reply, depts: result.depts, ts: Date.now(), day: todayKey() };
  archiveEntry("dailyBriefing", store.dailyBriefing);
  saveStore(store);
  if (store.settings?.alerts?.report) {
    sendPushToAll("إحاطة الصباح جاهزة", "اطّلع عليها من المنصة").catch(() => {});
  }
  return store.dailyBriefing;
}

// Competitor report — the heavy Apify + vision work runs on a schedule so the
// result is already waiting when Nawaf opens it, instead of making him sit
// through a multi-minute request.
async function generateCompetitorReport() {
  const reply = await callDepartment(
    "strategy",
    "أعدّ تقريرًا تنافسيًا اليوم: قارن أسعار باقات العمرة لدينا بأسعار المنافسين الظاهرة في منشوراتهم الحالية. اذكر الأسعار المرصودة لكل منافس، ثم وضّح موقعنا السعري مقابلهم، واختم بتوصية عملية واحدة."
  );
  store.competitorReport = { text: reply, ts: Date.now(), day: todayKey() };
  archiveEntry("competitorReport", store.competitorReport);
  saveStore(store);

  // Real-time undercut alert — compare numeric averages (already computed
  // for the monthly price-history point) instead of waiting for the weekly
  // report to surface a meaningful drop.
  try {
    const [ourAvg, competitorAvg] = await Promise.all([
      computeOwnUmrahAveragePrice().catch(() => null),
      computeCompetitorUmrahAveragePrice().catch(() => null),
    ]);
    if (ourAvg && competitorAvg && competitorAvg < ourAvg) {
      const dropPct = Math.round((1 - competitorAvg / ourAvg) * 100);
      sendPushToAll("⚠️ منافس خفّض سعره", `متوسط أسعار المنافسين أقل من أسعارنا بنسبة ${dropPct}% تقريبًا`).catch(() => {});
    }
  } catch {}

  return store.competitorReport;
}

function generateSecretaryBriefing() {
  return withAgent("secretary", "تجهيز الإحاطة الشخصية", generateSecretaryBriefingCore, (b) => b?.text);
}

async function generateSecretaryBriefingCore() {
  let system = SECRETARY_SYSTEM_BASE;
  try {
    const k = await fetchKrakenData();
    const city = gulfCityToday();
    system += `\n\nبيانات محسوبة الآن (استخدمها حرفيًا):
- سعر البيتكوين: $${k.btc.price.toLocaleString("en-US", { maximumFractionDigits: 2 })} (${k.btc.changePct >= 0 ? "+" : ""}${k.btc.changePct.toFixed(2)}% خلال اليوم)
- سعر الذهب (عبر PAXG، وكيل حي دقيق لسعر الأونصة): $${k.gold.price.toLocaleString("en-US", { maximumFractionDigits: 2 })} (${k.gold.changePct >= 0 ? "+" : ""}${k.gold.changePct.toFixed(2)}%)
- نسبة ربح/خسارة المحفظة الإجمالية: ${k.portfolioPct >= 0 ? "+" : ""}${k.portfolioPct.toFixed(2)}%
- مدينة اليوم لتوقعات الطقس: ${city}`;
  } catch (e) {
    system += `\n\n(تعذر جلب بيانات Kraken هذه المرة: ${e.message} — وضّح بصراحة في الرد أن أسعار البيتكوين/الذهب/المحفظة غير متوفرة اليوم بدل اختلاقها، واكتفِ بالنفط والطقس.)`;
  }

  const res = await callClaude({
    system,
    messages: [{ role: "user", content: "أعطني الإحاطة الصباحية" }],
    tools: [{ type: "web_search_20250305", name: "web_search" }],
  });
  const text = finalTextOf(res.content) || "تعذر تجهيز الإحاطة الشخصية اليوم.";
  store.secretaryBriefing = { text, ts: Date.now(), day: todayKey() };
  archiveEntry("secretaryBriefing", store.secretaryBriefing);
  saveStore(store);
  return store.secretaryBriefing;
}

// ---------------------------------------------------------------------------
// Office — live view of what the agents are really doing. Every agent run
// goes through withAgent(), which records it (state, duration, tokens) and
// pushes it to the office page over Server-Sent Events. Nothing here is
// simulated: an agent shows as working only while its Claude call is running.
// ---------------------------------------------------------------------------
const { AsyncLocalStorage } = require("async_hooks");
const agentCtx = new AsyncLocalStorage(); // which agent the current async call chain belongs to
const SECRETARY_NAME = "السكرتيرة";
const officeClients = new Set(); // open SSE responses
const officeBusy = {};  // agent id -> number of runs in flight
const officeTask = {};  // agent id -> what it is working on now

function officeAgents() {
  const list = [{ id: "gm", name: GM_NAME, role: "يستلم مهامك ويوزّعها على الأقسام" }];
  for (const [id, d] of Object.entries(DEPTS)) list.push({ id, name: d.name, role: d.role });
  list.push({ id: "secretary", name: SECRETARY_NAME, role: "الإحاطة الشخصية الصباحية" });
  return list;
}

function officeData() {
  if (!store.office) store.office = {};
  const d = store.office;
  d.stats = d.stats || {}; d.usage = d.usage || {}; d.log = d.log || [];
  return d;
}
const uaeDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dubai" }); // YYYY-MM-DD

function officeStats(id) {
  const s = officeData().stats[id] || {};
  return { done: s.done || 0, err: s.err || 0, ms: s.ms || 0, today: s.dayKey === uaeDay() ? s.day || 0 : 0 };
}
// Tokens are split into input and output because they are priced differently.
function officeUsage(id) {
  const u = officeData().usage[id] || {}, day = uaeDay();
  const d = u.dayKey === day, m = u.monthKey === day.slice(0, 7);
  const r = {
    day: d ? u.day || 0 : 0, month: m ? u.month || 0 : 0,
    dayIn: d ? u.dayIn || 0 : 0, dayOut: d ? u.dayOut || 0 : 0, monthIn: m ? u.monthIn || 0 : 0, monthOut: m ? u.monthOut || 0 : 0,
  };
  r.costDay = (r.dayIn * PRICE_IN_PER_MTOK + r.dayOut * PRICE_OUT_PER_MTOK) / 1e6;
  r.costMonth = (r.monthIn * PRICE_IN_PER_MTOK + r.monthOut * PRICE_OUT_PER_MTOK) / 1e6;
  return r;
}
// A call made outside any agent (e.g. reading a competitor's image) is still
// paid for: it is counted under "other" so the totals match the bill.
const OTHER_USAGE = { id: "other", name: "أخرى (بدون قسم)" };
function officeAddUsage(id, tokensIn, tokensOut) {
  if (!(tokensIn + tokensOut)) return;
  id = id || OTHER_USAGE.id;
  const c = officeUsage(id), day = uaeDay(), t = tokensIn + tokensOut;
  officeData().usage[id] = {
    dayKey: day, monthKey: day.slice(0, 7), day: c.day + t, month: c.month + t,
    dayIn: c.dayIn + tokensIn, dayOut: c.dayOut + tokensOut, monthIn: c.monthIn + tokensIn, monthOut: c.monthOut + tokensOut,
    days: addDay(officeData().usage[id] || {}, day, tokensIn, tokensOut),
  };
}

// The week's spend, per agent, by plain code: /cost and every Sunday at 9 AM.
function tgWeeklyCostText() {
  const usd = (n) => "$" + n.toFixed(n < 1 ? 3 : 2);
  const w = weekSummary(officeData().usage, [...officeAgents(), OTHER_USAGE], uaeDay(), { inPerM: PRICE_IN_PER_MTOK, outPerM: PRICE_OUT_PER_MTOK });
  if (!w.rows.length) return `<b>صرف Claude — آخر 7 أيام</b> (${w.from} → ${w.to})\nلا يوجد استهلاك مسجّل في هذه الأيام. (الصرف يوم بيوم يُسجَّل من 10 ديسمبر 2026.)`;
  const change = w.prevTotal > 0 ? ` (${w.total >= w.prevTotal ? "▲" : "▼"} ${Math.abs(Math.round(((w.total - w.prevTotal) / w.prevTotal) * 100))}% عن الأسبوع اللي قبله)` : "";
  const top = w.rows[0];
  const lines = w.rows.map((r) => `• ${telegram.escapeHtml(r.name)}: <b>${usd(r.cost)}</b>${w.total > 0 ? ` — ${Math.round((r.cost / w.total) * 100)}%` : ""}`);
  const days = w.perDay.map((d) => `${d.day.slice(5)}: ${usd(d.cost)}`).join(" · ");
  return `<b>💳 صرف Claude — آخر 7 أيام</b> (${w.from} → ${w.to})
المجموع: <b>${usd(w.total)}</b>${change}

${lines.join("\n")}

أكثر واحد صرف: <b>${telegram.escapeHtml(top.name)}</b>.
يوم بيوم: ${days}

تقدير من الاستهلاك الفعلي بسعر ${MODEL}؛ الرقم الرسمي في console.anthropic.com ← Cost. مكتب التداول له ميزانية منفصلة في ملخصاته.`;
}

function shortText(text, n = 90) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

function officeEmit(type, data) {
  if (!officeClients.size) return;
  const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of officeClients) res.write(frame);
}
function officeLog(who, text) {
  const d = officeData();
  const entry = { who, text: shortText(text, 200), ts: Date.now() };
  d.log.unshift(entry);
  d.log = d.log.slice(0, 60);
  officeEmit("log", entry);
}

function officeMetrics() {
  const exp = computeExpenseSummary(30), rev = computeRevenueSummary(30);
  const num = (n) => Math.round(n).toLocaleString("en-US");
  const last = (store.priceHistory || []).slice(-1)[0];
  const gap = last && Number(last.competitorAvg) > 0 && Number(last.ourAvg) > 0 ? ((last.ourAvg - last.competitorAvg) / last.competitorAvg) * 100 : null; // needs both real averages
  const stale = getStaleCustomers(3).length;
  const idle = officeAgents().filter((a) => !officeBusy[a.id]).length;
  const pending = (store.approvals || []).length;
  return {
    finance: { t: "مصاريف آخر 30 يوم (د.إ)", v: exp.total, s: num(exp.total) },
    accounting: { t: "دفعات مسجّلة (30 يوم)", v: exp.count, s: num(exp.count) },
    sales: { t: "إيرادات الحجوزات (30 يوم)", v: rev.total, s: num(rev.total) },
    strategy: { t: "سعرنا مقابل المنافسين", v: gap, s: gap == null ? "—" : `${gap > 0 ? "+" : ""}${Math.round(gap)}%` },
    communication: { t: "عملاء بانتظار متابعة", v: stale, s: num(stale) },
    marketing: { t: "مهام اليوم", v: officeStats("marketing").today, s: num(officeStats("marketing").today) },
    secretary: { t: "إحاطة اليوم", v: null, s: store.secretaryBriefing?.day === todayKey() ? "جاهزة" : "لم تُجهَّز" },
    meeting: { t: "قرارات بانتظارك", v: pending, s: num(pending) },
    break: { t: "وكلاء فاضيين الآن", v: idle, s: num(idle) },
  };
}

function officeSnapshot() {
  return {
    agents: officeAgents().map((a) => ({
      ...a, state: officeBusy[a.id] ? "working" : "idle", text: officeBusy[a.id] ? officeTask[a.id] || "" : "",
      stats: officeStats(a.id), usage: officeUsage(a.id),
    })),
    approvals: (store.approvals || []).map(({ id, from, title, why, meta, at }) => ({ id, from, title, why, meta, at })),
    log: officeData().log,
    metrics: officeMetrics(),
  };
}

// Runs `fn` as agent `id`: marks it working, attributes token usage to it,
// and reports how it ended. `summarize` turns the result into the one line
// shown in the office. A run that handled its own failure (callDepartment
// returns an apology instead of throwing) flags it through the context.
async function withAgent(id, task, fn, summarize = (r) => r) {
  const ctx = { id, failed: null };
  officeBusy[id] = (officeBusy[id] || 0) + 1;
  officeTask[id] = shortText(task, 60);
  officeEmit("agent", { id, state: "working", text: officeTask[id] });
  const t0 = Date.now();
  const finish = (error, result) => {
    officeBusy[id] = Math.max(0, (officeBusy[id] || 1) - 1);
    const s = officeStats(id), day = uaeDay();
    const text = error ? shortText(error, 120) : shortText(summarize(result), 120);
    officeData().stats[id] = error
      ? { done: s.done, err: s.err + 1, ms: s.ms, day: s.today, dayKey: day }
      : { done: s.done + 1, err: s.err, ms: s.ms + (Date.now() - t0), day: s.today + 1, dayKey: day };
    officeLog(id, error ? `خطأ: ${text}` : text);
    saveStore(store);
    officeEmit("agent", { id, state: error ? "error" : "done", text, busy: officeBusy[id] > 0, stats: officeStats(id), usage: officeUsage(id) });
    officeEmit("metrics", officeMetrics());
  };
  try {
    const result = await agentCtx.run(ctx, fn);
    finish(ctx.failed, result);
    return result;
  } catch (e) {
    finish(telegram.redact(e?.message || "خطأ غير معروف"));
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Telegram — approvals with inline buttons, and agent-error alerts, sent to
// Nawaf's own chat. All Bot API access lives in telegram.js; this section is
// only the business side: what gets sent, and what a button press does.
// ---------------------------------------------------------------------------
const GM_NAME = "المدير العام";
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "https://loop-gm-server-1.onrender.com").replace(/\/+$/, "");

function tgLogError(what, e) {
  console.error(`[telegram] ${what} failed:`, telegram.redact(e?.message || e));
}

function approvalText(a) {
  const h = telegram.escapeHtml;
  const lines = [`🔔 <b>طلب موافقة من ${h(a.from)}</b>`, "", `<b>${h(a.title)}</b>`, h(a.why)];
  if (a.meta) lines.push("", h(a.meta));
  return lines.join("\n");
}

function approvalKeyboard(id) {
  return { inline_keyboard: [[
    { text: "✅ موافق", callback_data: `ap:ok:${id}` },
    { text: "❌ رفض", callback_data: `ap:no:${id}` },
  ]] };
}

function decisionLine(ok, ts) {
  return `${ok ? "✅ <b>تمت الموافقة</b>" : "❌ <b>تم الرفض</b>"}\n🕒 ${telegram.uaeTime(new Date(ts))} (توقيت الإمارات)`;
}

// The one place approvals are created — records it, pushes to the browser,
// and sends the Telegram message with the two decision buttons.
function createApproval({ title, why, meta, from, test, payment }) {
  if (!store.approvals) store.approvals = [];
  const approval = {
    id: "a" + Date.now() + Math.random().toString(36).slice(2, 5),
    from: from || GM_NAME,
    icon: from && from !== GM_NAME ? "dept" : "gm",
    title, why, meta: meta || "",
    ...(payment && Number(payment.amount) > 0 ? { payment: { amount: Number(payment.amount), payee: String(payment.payee || ""), cat: payment.cat || "other" } } : {}),
    at: new Date().toLocaleString("ar-AE", { timeZone: "Asia/Dubai", hour: "numeric", minute: "2-digit" }),
    ...(test ? { test: true } : {}),
  };
  store.approvals.push(approval);
  saveStore(store);
  if (store.settings?.alerts?.approval !== false) {
    sendPushToAll("قرار ينتظر موافقتك", title).catch(() => {});
  }
  officeLog("gm", `طلب موافقتك: ${title}`);
  officeEmit("approval", { id: approval.id, from: approval.from, title, why, meta: approval.meta, at: approval.at });
  officeEmit("metrics", officeMetrics());
  if (telegram.enabled) {
    telegram.sendMessage(approvalText(approval), { reply_markup: approvalKeyboard(approval.id) })
      .then((msg) => {
        // Remembered so a decision made in the web app can update this message too.
        const live = (store.approvals || []).find((a) => a.id === approval.id);
        if (live) { live.tgMessageId = msg.message_id; saveStore(store); }
      })
      .catch((e) => tgLogError("approval message", e));
  }
  return approval;
}

// The one place approvals are resolved — from the web app or from Telegram.
// Returns the resolved approval (with decidedOk/decidedAt), or null if it
// doesn't exist or was already decided.
function decideApproval(id, ok, { viaTelegram = false } = {}) {
  const approval = (store.approvals || []).find((a) => a.id === id);
  if (!approval) return null;
  const ts = Date.now();
  store.approvals = store.approvals.filter((a) => a.id !== id);
  if (!store.decided) store.decided = [];
  store.decided.unshift({ id, title: approval.title, ok, ts });
  store.decided = store.decided.slice(0, 20);
  saveStore(store);
  approval.decidedOk = ok;
  approval.decidedAt = ts;
  officeLog("you", `${ok ? "وافقت على" : "رفضت"}: ${approval.title}`);
  // An approved payment: its ledger entry comes ready for one tap.
  if (ok && approval.payment) {
    const made = createLedgerDraft({ ...approval.payment, title: approval.title, date: Ledger.todayUAE() }, { source: "approval", approvalId: approval.id });
    if (made.errors) console.error("[ledger] draft from approval not made:", made.errors.join(" "));
  }
  officeEmit("decided", { id, ok, from: approval.from, title: approval.title });
  officeEmit("metrics", officeMetrics());
  // Decided in the web app: bring the Telegram message in line (the Telegram
  // path edits its own message from the callback handler).
  if (!viaTelegram && telegram.enabled && approval.tgMessageId) {
    telegram.editMessageText(approval.tgMessageId, `${approvalText(approval)}\n\n${decisionLine(ok, ts)}`)
      .catch((e) => tgLogError("approval message update", e));
  }
  return approval;
}

// ---------------------------------------------------------------------------
// Ledger drafts — a payment the GM (or an approved request) wants recorded.
// Nothing reaches the ledger until Nawaf taps "سجّلها" in Telegram or
// "تأكيد التسجيل" in the console; a draft can't be saved twice.
// ---------------------------------------------------------------------------
function ledgerDraftText(d) {
  const h = telegram.escapeHtml;
  const e = d.entry;
  const lines = ["🧾 <b>دفعة جاهزة للتسجيل في سجل المدفوعات</b>", "", `<b>${h(e.title)}</b>`];
  if (e.payee) lines.push(`الجهة: ${h(e.payee)}`);
  lines.push(`المبلغ: <b>${h(e.amount.toLocaleString("en-US", { maximumFractionDigits: 2 }))} د.إ</b>`);
  lines.push(`تاريخ الدفع: ${h(e.date)}`, `الفئة: ${h(Ledger.CAT_LABELS[e.cat] || e.cat)}`, `المصدر: ${h(Ledger.SOURCE_LABELS[e.source] || e.source)}`);
  if (e.notes) lines.push(h(e.notes));
  lines.push("", "لا تُسجّل إلا بعد ضغطك على «سجّلها».");
  return lines.join("\n");
}

function ledgerDraftKeyboard(id) {
  return { inline_keyboard: [[
    { text: "✅ سجّلها", callback_data: `ld:ok:${id}` },
    { text: "✖️ تجاهل", callback_data: `ld:no:${id}` },
  ]] };
}

function ledgerDraftDecisionLine(ok, ts) {
  return `${ok ? "✅ <b>سُجّلت في سجل المدفوعات</b>" : "✖️ <b>تم التجاهل</b>"}\n🕒 ${telegram.uaeTime(new Date(ts))} (توقيت الإمارات)`;
}

// → { draft } or { errors }
function createLedgerDraft(input, { source = "gm", approvalId = null } = {}) {
  const { entry, errors } = Ledger.normalizeEntry({ ...ledgerInput(input), source, approvalId }, { now: new Date() });
  if (errors) return { errors };
  entry.source = source;
  const draft = { id: "ld" + Date.now() + Math.random().toString(36).slice(2, 6), entry, at: Date.now() };
  store.ledgerDrafts = [draft, ...(store.ledgerDrafts || [])].slice(0, 20);
  saveStore(store);
  officeLog("accounting", `دفعة بانتظار تأكيدك: ${entry.title}`);
  if (telegram.enabled) {
    telegram.sendMessage(ledgerDraftText(draft), { reply_markup: ledgerDraftKeyboard(draft.id) })
      .then((msg) => {
        const live = (store.ledgerDrafts || []).find((d) => d.id === draft.id);
        if (live) { live.tgMessageId = msg.message_id; saveStore(store); }
      })
      .catch((e) => tgLogError("ledger draft message", e));
  }
  return { draft };
}

// Saves (ok) or drops a draft. → { draft, entry } or null if it's already gone.
async function decideLedgerDraft(id, ok, { viaTelegram = false } = {}) {
  const draft = (store.ledgerDrafts || []).find((d) => d.id === id);
  if (!draft) return null;
  if (ok && !ledgerReady) throw new Error("ledger not ready");
  store.ledgerDrafts = store.ledgerDrafts.filter((d) => d.id !== id); // taken first, so a second tap finds nothing
  let entry = null;
  if (ok) {
    try {
      entry = await ledgerSave({ ...draft.entry, updatedAt: Date.now() });
    } catch (e) {
      store.ledgerDrafts.unshift(draft);
      throw e;
    }
  }
  saveStore(store);
  const ts = Date.now();
  if (!viaTelegram && telegram.enabled && draft.tgMessageId) {
    telegram.editMessageText(draft.tgMessageId, `${ledgerDraftText(draft)}\n\n${ledgerDraftDecisionLine(ok, ts)}`)
      .catch((e) => tgLogError("ledger draft message update", e));
  }
  return { draft, entry, ts };
}

// Short Telegram alert when an agent fails. The same agent failing with the
// same error repeatedly (e.g. an API key that's down) alerts once per 10 min.
const recentAgentAlerts = new Map();
const creditAlertDue = createCreditAlertGate();
function notifyAgentError(agent, err) {
  // Out of credit: every agent fails the same way — one alert for all of them.
  if (isCreditExhausted(err)) {
    console.error(`[agent-error] ${agent}: Anthropic credit balance too low`);
    if (!telegram.enabled || store.settings?.alerts?.fail === false || !creditAlertDue()) return;
    telegram.sendMessage(`💳 <b>رصيد Anthropic خلص</b>\n${telegram.escapeHtml(CREDIT_MESSAGE)}\n🕒 ${telegram.uaeTime()}`)
      .catch((e) => tgLogError("credit alert", e));
    return;
  }
  const message = telegram.redact(err?.message || err || "خطأ غير معروف").slice(0, 300);
  console.error(`[agent-error] ${agent}: ${message}`);
  if (!telegram.enabled || store.settings?.alerts?.fail === false) return;
  const key = `${agent}|${message}`;
  const now = Date.now();
  if (now - (recentAgentAlerts.get(key) || 0) < 10 * 60 * 1000) return;
  recentAgentAlerts.set(key, now);
  for (const [k, t] of recentAgentAlerts) if (now - t > 10 * 60 * 1000) recentAgentAlerts.delete(k);
  telegram.sendMessage(`⚠️ <b>خطأ عند ${telegram.escapeHtml(agent)}</b>\n${telegram.escapeHtml(message)}\n🕒 ${telegram.uaeTime()}`)
    .catch((e) => tgLogError("error alert", e));
}

const CRON_AGENTS = {
  "competitor report": "الاستراتيجية", "daily briefing": GM_NAME, "secretary briefing": "السكرتيرة",
  "price point": "الاستراتيجية", "monthly report": "المالية", "weekly report": "المالية",
  "seasonal forecast": "الاستراتيجية", "marketing content": "التسويق", "trip alerts": "تنبيهات الرحلات",
};
function cronFail(what, e) {
  console.error(`[cron] ${what} failed:`, e.message);
  notifyAgentError(CRON_AGENTS[what] || what, e);
}

// A test message followed by a test approval, so both buttons can be tried.
async function runTelegramSelfTest() {
  await telegram.sendMessage(`✅ <b>Loop HQ متصل بتيليجرام</b>\nرسالة اختبار من السيرفر.\n🕒 ${telegram.uaeTime()} (توقيت الإمارات)`);
  createApproval({
    from: GM_NAME, test: true,
    title: "طلب موافقة تجريبي",
    why: "هذا طلب للاختبار فقط — جرّب زر الموافقة أو الرفض. لن يُنفَّذ أي شيء فعلي.",
    meta: "اكتب /test في أي وقت لإرسال طلب تجريبي جديد.",
  });
}

// ---------------------------------------------------------------------------
// Telegram chat — Nawaf talks to the general manager from Telegram. A message
// runs the same runGM() the console uses, on the same conversation history,
// so both stay in sync and the office shows the run like any other.
// ---------------------------------------------------------------------------
const TG_COMMANDS = [
  { command: "status", description: "حالة كل وكيل الآن" },
  { command: "cost", description: "تكلفة اليوم والشهر وآخر 7 أيام لكل وكيل" },
  { command: "pending", description: "القرارات المعلّقة مع أزرار الموافقة" },
  { command: "brief", description: "تشغيل إحاطة السكرتيرة" },
  { command: "report", description: "تقرير الصباح: السكرتير + المدير العام" },
  { command: "help", description: "طريقة الاستخدام" },
];
const TG_HELP = `<b>Loop — المدير العام على تيليجرام</b>

اكتب أي رسالة وتوصل للمدير العام مباشرة، بنفس محادثة اللوحة.
أرسل صورة أو ملف PDF (مع تعليق إن أردت) ويقرأه المدير.

<b>الأوامر</b>
/status — حالة كل وكيل الآن
/cost — تكلفة اليوم والشهر وآخر 7 أيام لكل وكيل
/pending — القرارات المعلّقة مع أزرار الموافقة
/brief — تشغيل إحاطة السكرتيرة
/report — تقرير الصباح كاملًا (يصلك تلقائيًا ٩ صباحًا)
/help — هذه الرسالة

<b>مكتب التداول (تجريبي)</b>
/trade_run — تشغيل فحص وتحليل الآن (أضف crypto للعملات فقط)
/trade_status — الحالة والميزانية وآخر تشغيل
/trade_stop — إيقاف التداول فورًا · /trade_resume — السماح به من جديد
/trade_test BTC 50 — صفقة اختبار صغيرة تمرّ بنفس الفحوص وموافقتك
/trade_close BTC — اقتراح إغلاق مركز (يحتاج موافقتك)

المدفوعات والنشر لا تُنفَّذ من المحادثة: تُرفع كطلب موافقة وتنتظر ضغطك على الزر.`;

// Claude writes Markdown; Telegram wants its own small HTML subset.
function tgFormat(text) {
  let t = telegram.escapeHtml(text);
  t = t.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => `<pre>${code.trimEnd()}</pre>`);
  t = t.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  t = t.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  t = t.replace(/^(\s*)[-*]\s+/gm, "$1• ");
  t = t.replace(/^\s*---+\s*$/gm, "—————");
  return t;
}

// Telegram rejects messages over 4096 characters. Split on paragraph, then
// line, then word boundaries, leaving headroom for the HTML tags formatting adds.
function tgChunks(text, max = 3500) {
  const chunks = [];
  let rest = String(text || "").trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.4) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.4) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.4) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function tgSendReply(text) {
  for (const chunk of tgChunks(text)) {
    const html = tgFormat(chunk);
    try {
      if (html.length > 4096) throw new Error("formatted chunk too long");
      await telegram.sendMessage(html);
    } catch (e) {
      // Unbalanced markup (or an over-long chunk) must not lose the reply: send it as plain text.
      for (const plain of tgChunks(chunk, 4000)) await telegram.sendMessage(plain, { parse_mode: undefined });
    }
  }
}

// Shows "typing…" until the returned function is called (the action expires after ~5s).
function tgTyping() {
  const tick = () => telegram.sendChatAction("typing").catch(() => {});
  tick();
  const timer = setInterval(tick, 4500);
  return () => clearInterval(timer);
}

// Photos and PDFs → the same { mediaType, data } shape the console uploads use.
const TG_MAX_FILE = 20 * 1024 * 1024; // the Bot API's own download limit
async function tgAttachment(msg) {
  let fileId = null, mediaType = null, size = 0;
  if (msg.photo?.length) {
    const best = msg.photo[msg.photo.length - 1]; // sizes are listed smallest first
    fileId = best.file_id; size = best.file_size || 0; mediaType = "image/jpeg";
  } else if (msg.document) {
    const mime = msg.document.mime_type || "";
    if (mime !== "application/pdf" && !/^image\/(jpeg|png|gif|webp)$/.test(mime)) return { unsupported: true };
    fileId = msg.document.file_id; size = msg.document.file_size || 0; mediaType = mime;
  } else return null;
  if (size > TG_MAX_FILE) return { tooBig: true };
  const buffer = await telegram.downloadFile(fileId);
  return { mediaType, data: buffer.toString("base64") };
}

function tgStatusText() {
  const lines = officeAgents().map((a) => {
    const s = officeStats(a.id);
    return officeBusy[a.id]
      ? `🔴 <b>${telegram.escapeHtml(a.name)}</b> — يشتغل: ${telegram.escapeHtml(officeTask[a.id] || "")}`
      : `🟢 <b>${telegram.escapeHtml(a.name)}</b> — فاضي (أنجز ${s.today} اليوم)`;
  });
  const pending = (store.approvals || []).length;
  return `<b>حالة الوكلاء</b>\n${lines.join("\n")}\n\n${pending ? `🔔 قرارات معلّقة: ${pending} — /pending` : "لا توجد قرارات معلّقة."}\n🕒 ${telegram.uaeTime()}`;
}

function tgCostText() {
  const usd = (n) => "$" + n.toFixed(n < 1 ? 3 : 2);
  const tok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "K" : String(n));
  let day = 0, month = 0, dayTok = 0, monthTok = 0;
  const rows = [];
  for (const a of officeAgents()) {
    const u = officeUsage(a.id);
    day += u.costDay; month += u.costMonth; dayTok += u.day; monthTok += u.month;
    if (u.month) rows.push(`• ${telegram.escapeHtml(a.name)}: اليوم ${usd(u.costDay)} · الشهر ${usd(u.costMonth)}`);
  }
  {
    const u = officeUsage(OTHER_USAGE.id);
    day += u.costDay; month += u.costMonth; dayTok += u.day; monthTok += u.month;
    if (u.month) rows.push(`• ${OTHER_USAGE.name}: اليوم ${usd(u.costDay)} · الشهر ${usd(u.costMonth)}`);
  }
  return `<b>تكلفة الوكلاء (Claude)</b>
اليوم: <b>${usd(day)}</b> (${tok(dayTok)} توكن)
هذا الشهر: <b>${usd(month)}</b> (${tok(monthTok)} توكن)
${rows.length ? "\n" + rows.join("\n") + "\n" : ""}
محسوبة من الاستهلاك الفعلي بسعر ${MODEL}: $${PRICE_IN_PER_MTOK} للمليون توكن إدخال و$${PRICE_OUT_PER_MTOK} إخراج. لا تشمل رسوم بحث الويب ولا الخدمات الأخرى، والحساب بدأ مع تفعيل هذه الميزة.`;
}

async function tgPending() {
  const list = store.approvals || [];
  if (!list.length) return telegram.sendMessage("لا توجد قرارات معلّقة.");
  for (const a of list) {
    const msg = await telegram.sendMessage(approvalText(a), { reply_markup: approvalKeyboard(a.id) });
    a.tgMessageId = msg.message_id; // the newest copy is the one a web decision updates
  }
  saveStore(store);
}

// One message at a time, in the order sent, so two quick messages can't
// interleave on the shared conversation history.
let tgQueue = Promise.resolve();
function tgEnqueue(fn) {
  tgQueue = tgQueue.then(fn).catch((e) => tgLogError("chat", e));
  return tgQueue;
}

async function tgHandleMessage(msg) {
  const text = (msg.text || msg.caption || "").trim();
  const command = /^\/([a-z0-9_]+)(@\w+)?(\s|$)/i.exec(msg.text || "")?.[1]?.toLowerCase();
  // Trading Desk commands are answered by the Trading Desk's own code and
  // stop here: they are never passed to the GM agent.
  if (command && tradingDesk.telegramCommands.has(command)) return tradingDesk.handleTelegramCommand(command, text);
  if (command === "test") return runTelegramSelfTest();
  if (command === "help" || command === "start") return telegram.sendMessage(TG_HELP);
  if (command === "status") return telegram.sendMessage(tgStatusText());
  if (command === "cost") { await telegram.sendMessage(tgCostText()); return telegram.sendMessage(tgWeeklyCostText()); }
  if (command === "pending") return tgPending();
  if (command === "brief") {
    const stop = tgTyping();
    try {
      const b = await generateSecretaryBriefing();
      await tgSendReply(b.text);
    } catch (e) {
      await telegram.sendMessage(`⚠️ تعذّر تجهيز الإحاطة: ${telegram.escapeHtml(telegram.redact(e.message).slice(0, 200))}`);
    } finally { stop(); }
    return;
  }
  if (command === "report") {
    const stop = tgTyping();
    try { await sendTelegramMorningReport({ force: true }); }
    catch (e) { await telegram.sendMessage(`⚠️ تعذّر تجهيز التقرير: ${telegram.escapeHtml(telegram.redact(e.message).slice(0, 200))}`); }
    finally { stop(); }
    return;
  }
  if (command) return telegram.sendMessage("أمر غير معروف. اكتب /help لعرض الأوامر.");

  const stop = tgTyping();
  try {
    const file = await tgAttachment(msg);
    if (file?.unsupported) return await telegram.sendMessage("أقدر أقرأ الصور وملفات PDF فقط.");
    if (file?.tooBig) return await telegram.sendMessage("الملف أكبر من 20 ميجابايت، وهذا حد تيليجرام للتنزيل.");
    if (!file && !text) return await telegram.sendMessage("أستقبل النص والصور وملفات PDF. اكتب /help للتفاصيل.");
    const label = file ? (file.mediaType === "application/pdf" ? "📎 ملف PDF" : "📎 صورة") : "";
    const display = [label, text].filter(Boolean).join(" — ") + " (تيليجرام)";
    const { reply, invoices } = await runGM(text, display, file ? [file] : undefined, {
      onDelegate: (names) => telegram.sendMessage(`⏳ المدير حوّل المهمة إلى: ${names.map(telegram.escapeHtml).join("، ")}`).catch(() => {}),
    });
    await tgSendReply(reply);
    for (const inv of invoices || []) {
      await telegram.sendMessage(`🧾 فاتورة ${telegram.escapeHtml(inv.number)} — ${telegram.escapeHtml(inv.customer)}\nافتحها وحمّل الـPDF: ${PUBLIC_URL}/invoices/${inv.id}`);
    }
  } catch (e) {
    await telegram.sendMessage(`⚠️ تعذّر تنفيذ الطلب: ${telegram.escapeHtml(telegram.redact(e.message).slice(0, 200))}`).catch(() => {});
  } finally { stop(); }
}

async function handleTelegramUpdate(update) {
  const cq = update.callback_query;
  if (cq) {
    // Trading Desk approval buttons are handled by the Trading Desk's own code.
    if (tradingDesk.ownsCallback(cq.data)) return tradingDesk.handleTelegramCallback(cq);
    const ld = /^ld:(ok|no):(.+)$/.exec(cq.data || "");
    if (ld) {
      const ok = ld[1] === "ok";
      const messageId = cq.message?.message_id;
      let done = null;
      try { done = await decideLedgerDraft(ld[2], ok, { viaTelegram: true }); }
      catch (e) {
        console.error("[ledger] draft not saved:", e.message);
        return telegram.answerCallbackQuery(cq.id, "تعذّر التسجيل الآن — جرّب بعد دقيقة");
      }
      if (!done) {
        await telegram.answerCallbackQuery(cq.id, "سبق البتّ في هذه الدفعة");
        if (messageId) await telegram.editMessageText(messageId, `${telegram.escapeHtml(cq.message.text || "")}\n\n⚪ هذه الدفعة لم تعد بانتظار التأكيد.`).catch(() => {});
        return;
      }
      await telegram.answerCallbackQuery(cq.id, ok ? "سُجّلت ✅" : "تم التجاهل");
      if (messageId) await telegram.editMessageText(messageId, `${ledgerDraftText(done.draft)}\n\n${ledgerDraftDecisionLine(ok, done.ts)}`).catch((e) => tgLogError("ledger draft edit", e));
      return;
    }
    const m = /^ap:(ok|no):(.+)$/.exec(cq.data || "");
    if (!m) return telegram.answerCallbackQuery(cq.id);
    const ok = m[1] === "ok";
    const approval = decideApproval(m[2], ok, { viaTelegram: true });
    const messageId = cq.message?.message_id;
    if (!approval) {
      // Already decided (second tap, or decided in the web app) or expired.
      const past = (store.decided || []).find((d) => d.id === m[2]);
      await telegram.answerCallbackQuery(cq.id, "سبق البتّ في هذا الطلب");
      if (messageId) {
        const tail = past ? decisionLine(past.ok, past.ts) : "⚪ هذا الطلب لم يعد قائمًا.";
        await telegram.editMessageText(messageId, `${telegram.escapeHtml(cq.message.text || "")}\n\n${tail}`).catch(() => {});
      }
      return;
    }
    await telegram.answerCallbackQuery(cq.id, ok ? "تمت الموافقة ✅" : "تم الرفض ❌");
    if (messageId) {
      await telegram.editMessageText(messageId, `${approvalText(approval)}\n\n${decisionLine(ok, approval.decidedAt)}`);
    }
    return;
  }
  if (update.message) return tgEnqueue(() => tgHandleMessage(update.message));
}

// Runs once the server is listening: registers the webhook, then — the first
// time this version runs with a working webhook — sends the test message and
// the test approval. The marker lives in the store so restarts don't repeat it.
const TELEGRAM_SELFTEST_MARK = "chat-v1";
async function startTelegram() {
  const registered = await telegram.registerWebhook(PUBLIC_URL);
  if (!registered) return;
  await telegram.setMyCommands([...TG_COMMANDS, ...tradingDesk.telegramCommandList]).catch((e) => tgLogError("setMyCommands", e));
  await storeReady;
  if (store.telegramSelfTest === TELEGRAM_SELFTEST_MARK) return;
  await telegram.sendMessage(`✅ <b>المحادثة مع المدير العام شغّالة</b>\nرسالة اختبار من السيرفر — 🕒 ${telegram.uaeTime()} (توقيت الإمارات)\n\n${TG_HELP}`);
  store.telegramSelfTest = TELEGRAM_SELFTEST_MARK;
  saveStore(store);
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const app = express();
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || "*",
  methods: ["GET", "POST", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));
// Accept the request body as JSON no matter what Content-Type header the
// client sent (or omitted) — this lets the frontend send POST requests
// without a "Content-Type: application/json" header, which avoids the CORS
// preflight (OPTIONS) round-trip that some free hosting edges mishandle.
app.use(express.json({ type: () => true, limit: "25mb" })); // voice clips + images arrive as base64
// No request is handled before the saved store has loaded (or the tries to
// load it have run out): a change made to the empty startup copy would be lost.
app.use((req, res, next) => { storeReady.then(() => next(), next); });

// ---------------------------------------------------------------------------
// Login — one password (CONSOLE_PASSWORD) for the console, /office and every
// /api/* route. Everything is closed by default; only the paths in
// OPEN_PATHS are reachable without a session. The Telegram webhook is one of
// them because it has its own check (the secret-token header).
//
// A session is a signed expiry timestamp, so it survives restarts with no
// storage, and changing the password signs everyone out. It is accepted as
// an HttpOnly cookie (pages served from this server), as a Bearer token (a
// console hosted elsewhere), or as ?token= on GET requests (EventSource and
// plain links can't send headers).
//
// Until CONSOLE_PASSWORD is set the API stays open as before and /office
// keeps its old OFFICE_USER / OFFICE_PASSWORD prompt, so deploying this
// doesn't lock out a console that hasn't been taught to log in yet.
// ---------------------------------------------------------------------------
const crypto = require("crypto");
const CONSOLE_PASSWORD = process.env.CONSOLE_PASSWORD || "";
const AUTH_ON = !!CONSOLE_PASSWORD;
const SESSION_COOKIE = "loop_session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_KEY = crypto.createHash("sha256").update("loop-session-v1:" + CONSOLE_PASSWORD).digest();
if (!AUTH_ON) console.warn("[auth] CONSOLE_PASSWORD is not set — the API is open to anyone with the URL");

app.set("trust proxy", 1); // Render terminates TLS in front of us; needed for req.ip / req.secure

function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function signSession(exp) {
  return crypto.createHmac("sha256", SESSION_KEY).update(String(exp)).digest("base64url");
}
function issueSession() {
  const exp = Date.now() + SESSION_MS;
  return `${exp}.${signSession(exp)}`;
}
function validSession(token) {
  const [exp, sig] = String(token || "").split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return safeEqual(sig, signSession(exp));
}
function sessionFrom(req) {
  const [scheme, value] = (req.get("Authorization") || "").split(" ");
  if (scheme === "Bearer" && value) return value;
  for (const part of (req.get("Cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) return part.slice(i + 1).trim();
  }
  if (req.method === "GET" && typeof req.query.token === "string") return req.query.token;
  return "";
}
function sessionCookie(req, token, maxAgeSec) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${req.secure ? "; Secure" : ""}`;
}

const OPEN_PATHS = new Set([
  "/login", "/api/login", "/api/logout", "/api/health",
  telegram.WEBHOOK_PATH,     // guarded by its own secret-token header
  "/auth/outlook/callback",  // Microsoft redirects here; it only accepts a valid OAuth code
  "/assets/logo.png", "/privacy",
  "/assets/fonts/tajawal/tajawal-regular.ttf", "/assets/fonts/tajawal/tajawal-medium.ttf", "/assets/fonts/tajawal/tajawal-bold.ttf", // the invoice font, nothing private
  "/sw.js",                  // the push service worker: no data in it, and browsers refetch it on their own
]);

app.use((req, res, next) => {
  if (!AUTH_ON || req.method === "OPTIONS") return next();
  const p = req.path.toLowerCase().replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
  if (OPEN_PATHS.has(p)) return next();
  if (validSession(sessionFrom(req))) return next();
  if (p.startsWith("/api/") || req.method !== "GET") return res.status(401).json({ error: "login required" });
  res.redirect("/login?next=" + encodeURIComponent(p));
});

// Ten wrong passwords from one address locks that address out for 15 minutes.
const loginFailures = new Map(); // ip -> { count, until }
app.post("/api/login", (req, res) => {
  if (!AUTH_ON) return res.status(503).json({ error: "login is not configured (CONSOLE_PASSWORD)" });
  const now = Date.now();
  const f = loginFailures.get(req.ip);
  if (f && f.count >= 10 && f.until > now) return res.status(429).json({ error: "too many attempts, try again later" });
  if (!safeEqual(req.body?.password ?? "", CONSOLE_PASSWORD)) {
    const next = f && f.until > now ? f : { count: 0, until: 0 };
    loginFailures.set(req.ip, { count: next.count + 1, until: now + 15 * 60 * 1000 });
    if (loginFailures.size > 5000) loginFailures.clear();
    return res.status(401).json({ error: "wrong password" });
  }
  loginFailures.delete(req.ip);
  const token = issueSession();
  res.set("Set-Cookie", sessionCookie(req, token, SESSION_MS / 1000));
  res.json({ ok: true, token, expiresAt: Number(token.split(".")[0]) });
});

app.post("/api/logout", (req, res) => {
  res.set("Set-Cookie", sessionCookie(req, "", 0));
  res.json({ ok: true });
});

app.get("/login", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.type("html").send(`<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loop — تسجيل الدخول</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10153A;color:#EAF0FF;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif}
  form{width:min(340px,calc(100vw - 32px));display:flex;flex-direction:column;gap:12px;padding:24px;border-radius:18px;background:rgba(22,28,72,.82);border:1px solid rgba(150,170,255,.2)}
  h1{margin:0 0 4px;font-size:20px} label{font-size:13px;color:#9DA8DA}
  input{font:inherit;font-size:16px;padding:11px 12px;border-radius:12px;border:1px solid rgba(150,170,255,.25);background:rgba(150,170,255,.1);color:inherit}
  button{font:inherit;font-weight:700;padding:11px;border:0;border-radius:12px;background:#3EE6FF;color:#0B1240;cursor:pointer}
  input:focus,button:focus-visible{outline:2px solid #3EE6FF;outline-offset:2px}
  p{margin:0;min-height:1.4em;font-size:13px;color:#FFB547}
</style></head><body>
<form id="f">
  <h1>Loop — مجلس الإدارة الرقمي</h1>
  <label for="pw">كلمة المرور</label>
  <input id="pw" type="password" autocomplete="current-password" required autofocus>
  <button>دخول</button>
  <p id="msg" role="alert"></p>
</form>
<script>
  const next = new URLSearchParams(location.search).get("next") || "/";
  document.getElementById("f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("msg"); msg.textContent = "";
    try {
      const r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: document.getElementById("pw").value }) });
      if (r.ok) return location.replace(/^\\/(?![\\/\\\\])/.test(next) ? next : "/");
      msg.textContent = r.status === 429 ? "محاولات كثيرة، جرّب بعد ربع ساعة." : r.status === 503 ? "تسجيل الدخول غير مفعّل على السيرفر." : "كلمة المرور غير صحيحة.";
    } catch { msg.textContent = "تعذّر الاتصال بالسيرفر."; }
  });
</script></body></html>`);
});

app.get("/api/health", (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// Trading Desk (eToro DEMO, read-only for now) — an isolated module. It is
// mounted here, after the login gate, and is deliberately not connected to
// the GM, the department agents or the secretary.
const tradingDesk = require("./trading").mount(app, { authOn: AUTH_ON, telegram });

// Consolidated connectivity flags for the "system status" panel.
// Open in the browser after setting the Google variables on Render: shows
// whether the key works and what the GM can see in the sheet and the folder.
app.get("/api/google/check", async (req, res) => {
  const out = { ...gws.status };
  try { await gws.accessToken(); out.key = "ok"; } catch (e) { out.key = e.message; return res.json(out); }
  if (gws.status.sheet) { try { out.sheet = await gws.sheetRead({}); } catch (e) { out.sheet = "❌ " + e.message; } }
  else out.sheet = "GOOGLE_WORKSPACE_SHEET_ID غير مضاف";
  if (gws.status.partners) { try { out.partners = await gws.partnerDocsList({}); } catch (e) { out.partners = "❌ " + e.message; } }
  else out.partners = "GOOGLE_PARTNERS_FOLDER_ID غير مضاف";
  res.json(out);
});

app.get("/api/status", (req, res) => {
  res.json({
    server: true,
    claude: !!process.env.ANTHROPIC_API_KEY,
    apify: !!APIFY_TOKEN,
    sheets: true,
    outlook: !!store.outlookRefreshToken,
    drive: !!(DRIVE_API_KEY && DRIVE_FOLDER_ID),
    googleSheet: gws.status.sheet,
    googlePartners: gws.status.partners,
    meta: !!(META_TOKEN && META_IG_USER_ID),
    push: !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
    echonova: !!ECHONOVA_API_KEY,
    telegram: telegram.enabled,
    login: AUTH_ON,
    lastUpdate: new Date().toISOString(),
  });
});

app.get("/api/push/vapid-public-key", (req, res) => {
  if (!VAPID_PUBLIC_KEY) return res.status(404).json({ error: "push not configured" });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

app.post("/api/push/subscribe", (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint) return res.status(400).json({ error: "invalid subscription" });
  if (!store.pushSubscriptions) store.pushSubscriptions = [];
  if (!store.pushSubscriptions.some((s) => s.endpoint === sub.endpoint)) {
    store.pushSubscriptions.push(sub);
    saveStore(store);
  }
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", (req, res) => {
  const { endpoint } = req.body || {};
  store.pushSubscriptions = (store.pushSubscriptions || []).filter((s) => s.endpoint !== endpoint);
  saveStore(store);
  res.json({ ok: true });
});

// One-time Outlook login flow. Nawaf visits /auth/outlook/start once, signs
// in with Microsoft, and this callback exchanges the resulting code for a
// refresh token stored persistently — no further logins needed after that.
app.get("/auth/outlook/start", (req, res) => {
  if (!OUTLOOK_CLIENT_ID) return res.status(500).send("OUTLOOK_CLIENT_ID غير مضاف بعد على السيرفر.");
  const url = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  url.searchParams.set("client_id", OUTLOOK_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", OUTLOOK_REDIRECT_URI);
  url.searchParams.set("scope", OUTLOOK_SCOPES);
  url.searchParams.set("response_mode", "query");
  res.redirect(url.toString());
});

app.get("/auth/outlook/callback", async (req, res) => {
  const { code, error, error_description } = req.query;
  if (error) return res.status(400).send(`<div dir="rtl" style="font-family:sans-serif;padding:40px;">تعذر الربط: ${error_description || error}</div>`);
  try {
    const data = await outlookTokenRequest({
      client_id: OUTLOOK_CLIENT_ID,
      client_secret: OUTLOOK_CLIENT_SECRET,
      grant_type: "authorization_code",
      code: code,
      redirect_uri: OUTLOOK_REDIRECT_URI,
      scope: OUTLOOK_SCOPES,
    });
    store.outlookRefreshToken = data.refresh_token;
    saveStore(store);
    res.send(`<div dir="rtl" style="font-family:sans-serif;padding:40px;text-align:center;">✅ تم ربط بريدك بنجاح. ارجع للمنصة وجرّب تسأل المدير العام عن بريدك.</div>`);
  } catch (e) {
    res.status(500).send(`<div dir="rtl" style="font-family:sans-serif;padding:40px;">فشل الربط: ${e.message}</div>`);
  }
});

// A real, live Privacy Policy page — Meta requires this URL before an app
// can go Live and before App Review will accept a submission.
// Loop's logo, served from the server itself so it has a stable public URL
// usable as an <img src> in HTML email signatures.
const LOGO_BASE64 = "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";
app.get("/assets/logo.png", (req, res) => {
  res.set("Content-Type", "image/png");
  res.set("Cache-Control", "public, max-age=86400");
  res.send(Buffer.from(LOGO_BASE64, "base64"));
});

// ---------------------------------------------------------------------------
// Pages served by this server, behind the login above: the office page at
// /office and, once its file is in the repo, the console itself at /. Each
// file is sent from its one route — there is no static folder, so neither
// has a second, unprotected URL.
// ---------------------------------------------------------------------------
const OFFICE_FILE = path.join(__dirname, "public", "office.html");
const CONSOLE_FILE = path.join(__dirname, "public", "console.html");

// Only used while CONSOLE_PASSWORD is not set yet: the office page's original
// OFFICE_USER / OFFICE_PASSWORD prompt. Remove once the single login is on.
function legacyOfficeLogin(req, res, next) {
  if (AUTH_ON) return next(); // already checked by the login middleware
  const user = (process.env.OFFICE_USER || "").trim();
  const pass = process.env.OFFICE_PASSWORD || "";
  if (!user || !pass) {
    return res.status(503).type("text/plain; charset=utf-8").send("صفحة المكتب مقفلة: أضف CONSOLE_PASSWORD في إعدادات السيرفر.");
  }
  const [scheme, encoded] = (req.get("Authorization") || "").split(" ");
  if (scheme === "Basic" && encoded) {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep > 0 && safeEqual(decoded.slice(0, sep), user) && safeEqual(decoded.slice(sep + 1), pass)) return next();
  }
  res.set("WWW-Authenticate", 'Basic realm="Loop HQ", charset="UTF-8"');
  res.status(401).type("text/plain; charset=utf-8").send("تسجيل الدخول مطلوب.");
}

function sendPage(file, missing) {
  return (req, res) => {
    if (!fs.existsSync(file)) return res.status(404).type("text/plain; charset=utf-8").send(missing);
    res.set("Cache-Control", "private, no-store");
    res.sendFile(file);
  };
}

// Express ignores the trailing slash, so this is both /office and /office/.
app.get("/office", legacyOfficeLogin, sendPage(OFFICE_FILE, "ملف public/office.html غير موجود في المستودع."));

// The console's push service worker has to live at the site root.
app.get("/sw.js", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.type("application/javascript").sendFile(path.join(__dirname, "public", "sw.js"));
});

// The console is only ever served to a logged-in session.
app.get("/", (req, res, next) => (AUTH_ON ? next() : res.status(503).type("text/plain; charset=utf-8").send("أضف CONSOLE_PASSWORD في إعدادات السيرفر لفتح اللوحة.")),
  sendPage(CONSOLE_FILE, "ملف public/console.html غير موجود في المستودع."));

app.get("/privacy", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>سياسة الخصوصية — Loop Travel & Tourism</title>
<style>
  body { font-family: -apple-system, 'Segoe UI', Tahoma, sans-serif; max-width: 700px; margin: 40px auto; padding: 0 20px; line-height: 1.8; color: #222; }
  h1 { font-size: 22px; } h2 { font-size: 17px; margin-top: 28px; }
  p, li { color: #333; }
</style>
</head>
<body>
<h1>سياسة الخصوصية — منصة Loop Travel & Tourism الداخلية</h1>
<p>آخر تحديث: 2026</p>

<p>هذه المنصة أداة إدارية داخلية تستخدمها شركة Loop Travel & Tourism (وكالة سفريات وسياحة، الإمارات العربية المتحدة) لتشغيل مساعد إداري ذكي يخدم فريق العمل الداخلي فقط. هذه الصفحة توضّح كيف تتعامل المنصة مع البيانات.

<h2>البيانات التي تُعالَج</h2>
<ul>
  <li>بيانات عامة من حساب Loop على انستغرام (مثل عدد المتابعين وعدد المنشورات ونصوص المنشورات العامة) عبر واجهة Instagram Graph API الرسمية من Meta، لغرض تحليل أداء الحساب داخليًا.</li>
  <li>بيانات أسعار وباقات السفر الخاصة بالشركة (من ملفات جداول بيانات داخلية).</li>
  <li>محتوى المحادثات بين موظفي الشركة والمساعد الإداري الذكي، لغرض تقديم توصيات إدارية.</li>
</ul>

<h2>كيف تُستخدم البيانات</h2>
<p>تُستخدم هذه البيانات حصريًا للأغراض الإدارية الداخلية لشركة Loop (تحليل الأداء، دعم القرار، خدمة العملاء). لا تُباع أو تُشارك هذه البيانات مع أي طرف ثالث لأغراض تسويقية أو إعلانية.</p>

<h2>مشاركة البيانات مع خدمات خارجية</h2>
<p>تعتمد المنصة على مزودي خدمة تقنيين لتشغيلها، وهم:</p>
<ul>
  <li><strong>Anthropic</strong> — لمعالجة اللغة الطبيعية عبر واجهة Claude API.</li>
  <li><strong>Meta Platforms</strong> — عبر Instagram Graph API الرسمية، للوصول لبيانات حساب الشركة العامة.</li>
  <li><strong>Google</strong> — لقراءة جداول بيانات الأسعار الداخلية عبر Google Sheets.</li>
</ul>
<p>هذه الخدمات تُستخدم فقط لتشغيل وظائف المنصة، ولا تُستخدم بياناتها لأي غرض آخر.</p>

<h2>الاحتفاظ بالبيانات</h2>
<p>تُخزَّن سجلات المحادثات والاستشارات على سيرفر المنصة الخاص بالشركة، ويمكن حذفها بالكامل في أي وقت من قبل مدير النظام.</p>

<h2>التواصل</h2>
<p>لأي استفسار متعلق بهذه السياسة، يُرجى التواصل عبر واتساب: +971 54 544 4003.</p>
</body>
</html>`);
});

// Cheap diagnostic — checks the Meta connection without spending on a Claude call.
app.get("/api/meta/status", async (req, res) => {
  const result = { metaConfigured: !!(META_TOKEN && META_IG_USER_ID), apifyConfigured: !!APIFY_TOKEN };

  if (result.metaConfigured) {
    try {
      result.ownAccount = await metaGraph(META_IG_USER_ID, { fields: "username,followers_count,media_count" });
    } catch (e) {
      result.ownAccountError = e.message;
    }
  }

  if (APIFY_TOKEN) {
    try {
      const first = getCompetitorUsernames()[0];
      const sample = await fetchCompetitorProfile(first, { fresh: true });
      result.sampleCompetitor = sample
        ? {
            username: sample.username,
            followers_count: sample.followers_count,
            postsFetched: sample.media?.data?.length || 0,
            latestCaption: cutText(sample.media?.data?.[0]?.caption, 120),
          }
        : null;
      if (!sample) result.sampleCompetitorError = competitorErrors[first] || "لم تُرجع Apify أي نتائج";
    } catch (e) {
      result.sampleCompetitorError = e.message;
    }
  } else {
    result.sampleCompetitorError = "APIFY_API_TOKEN غير مضاف بعد";
  }

  res.json(result);
});

app.get("/api/state", (req, res) => {
  res.json({
    gmDisplayLog: store.gmDisplayLog,
    deptLogs: store.deptLogs,
    dailyBriefing: store.dailyBriefing,
    secretaryBriefing: store.secretaryBriefing,
    competitorReport: store.competitorReport,
    priceHistory: store.priceHistory || [],
    payments: store.payments || [],
    ledgerDrafts: (store.ledgerDrafts || []).map(({ id, entry, at }) => ({ id, at, ...entry, id })),
    ledgerReady,
    approvals: store.approvals || [],
    decided: store.decided || [],
    settings: store.settings || DEFAULT_SETTINGS,
    customers: store.customers || [],
    recurringPayments: store.recurringPayments || [],
    bookings: store.bookings || [],
    packages: getPackages(),
    competitors: store.competitors && store.competitors.length ? store.competitors : DEFAULT_COMPETITORS,
    periodicReports: store.periodicReports || { weekly: null, monthly: null },
    seasonalForecast: store.seasonalForecast || null,
    marketingContent: store.marketingContent || null,
  });
});

const ledgerBusy = (res) => res.status(503).json({ error: "سجل المدفوعات غير متاح مؤقتًا — حاول بعد دقيقة." });
// Fields a request may not set directly.
const LEDGER_FIXED_FIELDS = ["id", "createdAt", "updatedAt", "amountFils", "hasImage", "source", "image", "removeImage"];
const ledgerInput = (body) => {
  const out = { ...(body || {}) };
  for (const k of LEDGER_FIXED_FIELDS) delete out[k];
  return out;
};

app.post("/api/payments", async (req, res) => {
  if (!ledgerReady) return ledgerBusy(res);
  const body = req.body || {};
  const source = ["manual", "scan", "recurring"].includes(body.source) ? body.source : body.image ? "scan" : "manual";
  const { entry, errors } = Ledger.normalizeEntry({ ...ledgerInput(body), source }, { now: new Date() });
  if (errors) return res.status(400).json({ error: errors.join(" ") });
  try {
    const warning = await ledgerAttachImage(entry, body.image);
    await ledgerSave(entry);
    res.json(warning ? { ...entry, warning } : entry);
  } catch (e) {
    console.error("[ledger] payment not saved:", e.message);
    res.status(502).json({ error: "تعذّر حفظ الدفعة — لم تُسجّل. حاول مرة ثانية." });
  }
});

// Edit a saved payment (amount, category, linked booking…). An image sent as
// a data URL replaces the photo; removeImage: true removes it; anything else
// keeps it.
app.patch("/api/payments/:id", async (req, res) => {
  if (!ledgerReady) return ledgerBusy(res);
  const prev = (store.payments || []).find((x) => x.id === req.params.id);
  if (!prev) return res.status(404).json({ error: "not found" });
  const body = req.body || {};
  const { entry, errors } = Ledger.normalizeEntry(ledgerInput(body), { now: new Date(), prev });
  if (errors) return res.status(400).json({ error: errors.join(" ") });
  try {
    let warning = null;
    if (body.removeImage === true && prev.hasImage) { await ledgerStore.removeImage(entry.id); entry.hasImage = false; }
    else warning = await ledgerAttachImage(entry, body.image);
    await ledgerSave(entry);
    res.json(warning ? { ...entry, warning } : entry);
  } catch (e) {
    console.error("[ledger] payment edit not saved:", e.message);
    res.status(502).json({ error: "تعذّر حفظ التعديل — بقيت الدفعة كما كانت." });
  }
});

app.delete("/api/payments/:id", async (req, res) => {
  if (!ledgerReady) return ledgerBusy(res);
  try {
    await ledgerDelete(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    console.error("[ledger] payment not deleted:", e.message);
    res.status(502).json({ error: "تعذّر حذف الدفعة — حاول مرة ثانية." });
  }
});

// The invoice photo of one entry, kept apart from the entries.
app.get("/api/payments/:id/image", async (req, res) => {
  const p = (store.payments || []).find((x) => x.id === req.params.id);
  if (!p) return res.status(404).end();
  try {
    const parsed = parseDataUrl(p.image || (p.hasImage ? await ledgerStore.getImage(p.id) : null));
    if (!parsed) return res.status(404).end();
    res.set("Cache-Control", "private, max-age=86400");
    res.type(parsed.type).send(parsed.buffer);
  } catch (e) {
    console.error("[ledger] photo not read:", e.message);
    res.status(502).end();
  }
});

// The ledger with its running total and monthly view, worked out by ledger.js.
// ?period=this_month|last_month|this_year|all or ?from=YYYY-MM-DD&to=…, &cat=…
app.get("/api/ledger", (req, res) => {
  const q = req.query || {};
  const range = q.from || q.to ? Ledger.rangeFor("custom", Ledger.todayUAE(), { from: q.from, to: q.to }) : Ledger.rangeFor(q.period || "all", Ledger.todayUAE());
  const cat = Ledger.CATS.includes(q.cat) ? q.cat : null;
  const v = Ledger.view(store.payments || [], { ...range, cat });
  res.json({ ready: ledgerReady, ...v, rows: v.rows.slice().reverse(), problems: Ledger.checkView(v) });
});

// The console page and the GM use the same totals code.
app.get("/assets/ledger.js", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.type("application/javascript").sendFile(path.join(__dirname, "ledger.js"));
});

// A printable invoice page — opens in the browser, which Safari on iPad can
// turn into a real PDF via Share → Print → Save to Files. Real server-side
// PDF generation with correct Arabic letter shaping is a much bigger, riskier
// undertaking (needs a headless-browser dependency too heavy for the free
// tier); this gets the same end result using the browser's own native,
// already-correct Arabic text rendering.
// Customer invoices made by the GM: the data (behind the login), and the page
// that draws it and turns it into a PDF on the phone.
app.get("/api/invoices/:id", (req, res) => {
  const inv = (store.invoices || []).find((x) => x.id === req.params.id);
  if (!inv) return res.status(404).json({ error: "الفاتورة غير موجودة." });
  res.json(inv);
});
// Tajawal, the invoice's font (SIL Open Font License, public/fonts/tajawal/OFL.txt): only these three files.
const INVOICE_FONTS = new Set(["Tajawal-Regular.ttf", "Tajawal-Medium.ttf", "Tajawal-Bold.ttf"]);
app.get("/assets/fonts/tajawal/:file", (req, res) => {
  if (!INVOICE_FONTS.has(req.params.file)) return res.status(404).end();
  res.set("Cache-Control", "public, max-age=2592000");
  res.type("font/ttf").sendFile(path.join(__dirname, "public", "fonts", "tajawal", req.params.file));
});
app.get("/invoices/:id", sendPage(path.join(__dirname, "public", "invoice.html"), "ملف public/invoice.html غير موجود في المستودع."));

app.get("/api/payments/:id/invoice", (req, res) => {
  const p = (store.payments || []).find((x) => x.id === req.params.id);
  if (!p) return res.status(404).send("الفاتورة غير موجودة.");
  const catLabel = EXPENSE_CAT_LABELS[p.cat] || p.cat;
  const h = telegram.escapeHtml; // the entry's text can come from an invoice photo
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>فاتورة — ${h(p.title)}</title>
<style>
  @media print { @page { margin: 18mm; } }
  body { font-family: -apple-system, 'Segoe UI', Tahoma, sans-serif; max-width: 680px; margin: 40px auto; padding: 0 24px; color: #1a1a1a; }
  .head { display: flex; align-items: center; justify-content: space-between; border-bottom: 2px solid #1a1a1a; padding-bottom: 16px; margin-bottom: 24px; }
  .head img { height: 48px; }
  h1 { font-size: 20px; margin: 0; }
  table { width: 100%; border-collapse: collapse; margin: 20px 0; }
  td { padding: 10px 4px; border-bottom: 1px solid #e5e0dc; font-size: 14px; }
  td:first-child { color: #666; width: 40%; }
  .total { font-size: 18px; font-weight: bold; text-align: left; margin-top: 10px; }
  .foot { margin-top: 40px; padding-top: 16px; border-top: 1px solid #e5e0dc; font-size: 12px; color: #666; }
  .print-btn { position: fixed; top: 16px; left: 16px; padding: 10px 18px; background: #1a1a1a; color: #fff; border: none; border-radius: 10px; font-size: 14px; }
  @media print { .print-btn { display: none; } }
</style>
</head>
<body>
<button class="print-btn" onclick="window.print()">طباعة / حفظ PDF</button>
<div class="head">
  <img src="${LOGO_PUBLIC_URL}" alt="Loop" />
  <h1>فاتورة</h1>
</div>
<table>
  <tr><td>الوصف</td><td>${h(p.title)}</td></tr>
  <tr><td>الجهة المستفيدة</td><td>${h(p.payee || "—")}</td></tr>
  <tr><td>الفئة</td><td>${catLabel}</td></tr>
  <tr><td>تاريخ الدفع</td><td>${h(p.date)}</td></tr>
  <tr><td>طريقة الدفع</td><td>${h(p.method || "—")}</td></tr>
  <tr><td>رقم الفاتورة</td><td>${h(p.invoice || "—")}</td></tr>
  ${p.notes ? `<tr><td>ملاحظات</td><td>${h(p.notes)}</td></tr>` : ""}
</table>
<div class="total">الإجمالي: ${p.amount} د.إ</div>
<div class="foot">Loop Travel &amp; Tourism — الإمارات العربية المتحدة | WhatsApp: +971 54 544 4003</div>
</body>
</html>`);
});

app.post("/api/ledger-drafts/:id/decide", async (req, res) => {
  const ok = (req.body || {}).decision === "save";
  try {
    const done = await decideLedgerDraft(req.params.id, ok);
    if (!done) return res.status(404).json({ error: "هذه الدفعة لم تعد بانتظار التأكيد." });
    res.json({ ok: true, saved: ok, entry: done.entry });
  } catch (e) {
    console.error("[ledger] draft not saved:", e.message);
    res.status(503).json({ error: "تعذّر التسجيل الآن — حاول بعد دقيقة." });
  }
});

app.post("/api/approvals/:id/decide", (req, res) => {
  const { decision } = req.body || {};
  const approval = decideApproval(req.params.id, decision === "approve");
  if (!approval) return res.status(404).json({ error: "not found" });
  res.json({ ok: true });
});

// Telegram webhook. Two gates before anything is acted on: the request must
// carry the secret registered with setWebhook, and the update must come from
// Nawaf's own chat. Telegram gets its 200 straight away; the work happens after.
app.post(telegram.WEBHOOK_PATH, (req, res) => {
  if (!telegram.isAuthenticWebhook(req)) return res.status(403).json({ error: "forbidden" });
  res.json({ ok: true });
  const update = req.body || {};
  if (!telegram.isFromOwnerChat(update)) return;
  handleTelegramUpdate(update).catch((e) => tgLogError("update handling", e));
});

// Office page data: a snapshot, and a Server-Sent Events stream of everything
// that happens after it. Both sit behind the same login as the rest of /api.
app.get("/api/office/state", (req, res) => res.json(officeSnapshot()));

app.get("/api/office/stream", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // tell proxies not to buffer the stream
  });
  res.flushHeaders();
  res.write(`retry: 4000\n\nevent: state\ndata: ${JSON.stringify(officeSnapshot())}\n\n`);
  officeClients.add(res);
  req.on("close", () => officeClients.delete(res));
});
// Idle proxies drop silent connections; a comment line every 25s keeps it open.
setInterval(() => { for (const res of officeClients) res.write(": ping\n\n"); }, 25000).unref();

app.patch("/api/settings", (req, res) => {
  store.settings = { ...DEFAULT_SETTINGS, ...store.settings, ...(req.body || {}) };
  saveStore(store);
  res.json(store.settings);
});

// ---------------------------------------------------------------------------
// CRM — a lightweight customer/lead tracker: name, inquiry source, stage,
// last-contact date. Lets the GM flag leads nobody has followed up with.
// ---------------------------------------------------------------------------
app.post("/api/customers", (req, res) => {
  const c = req.body || {};
  if (!c.name) return res.status(400).json({ error: "name is required" });
  const customer = {
    id: "c" + Date.now(),
    name: c.name,
    source: c.source || "", // instagram | whatsapp | other
    stage: c.stage || "new", // new | quoted | booked | lost
    lastContact: c.lastContact || todayISO(),
    notes: c.notes || "",
    createdAt: todayISO(),
  };
  if (!store.customers) store.customers = [];
  store.customers.unshift(customer);
  saveStore(store);
  res.json(customer);
});

app.patch("/api/customers/:id", (req, res) => {
  const c = (store.customers || []).find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: "not found" });
  Object.assign(c, req.body || {});
  saveStore(store);
  res.json(c);
});

app.delete("/api/customers/:id", (req, res) => {
  store.customers = (store.customers || []).filter((c) => c.id !== req.params.id);
  saveStore(store);
  res.json({ ok: true });
});

function getStaleCustomers(days = 3) {
  const cutoff = Date.now() - days * 86400000;
  return (store.customers || []).filter(
    (c) => !["booked", "lost"].includes(c.stage) && new Date(c.lastContact).getTime() < cutoff
  );
}

// ---------------------------------------------------------------------------
// Recurring payments — supplier fees, licenses, subscriptions that repeat
// monthly. The daily cron checks what's due soon and surfaces it in the
// morning briefing instead of Nawaf discovering it late.
// ---------------------------------------------------------------------------
app.post("/api/recurring-payments", (req, res) => {
  const r = req.body || {};
  if (!r.title || !r.dueDayOfMonth) return res.status(400).json({ error: "title and dueDayOfMonth are required" });
  const rp = {
    id: "r" + Date.now(),
    title: r.title,
    payee: r.payee || "",
    amount: Number(r.amount) || 0,
    cat: r.cat || "other",
    dueDayOfMonth: Math.min(28, Math.max(1, Number(r.dueDayOfMonth) || 1)),
    notes: r.notes || "",
    lastRemindedMonth: null,
  };
  if (!store.recurringPayments) store.recurringPayments = [];
  store.recurringPayments.push(rp);
  saveStore(store);
  res.json(rp);
});

app.delete("/api/recurring-payments/:id", (req, res) => {
  store.recurringPayments = (store.recurringPayments || []).filter((r) => r.id !== req.params.id);
  saveStore(store);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Bookings — the real revenue ledger. Separate from `payments` (expenses),
// so periodic reports can compute actual profit instead of only expenses.
// ---------------------------------------------------------------------------
app.post("/api/bookings", (req, res) => {
  const b = req.body || {};
  if (!b.amount || !b.customerName) return res.status(400).json({ error: "customerName and amount are required" });
  const booking = {
    id: "bk" + Date.now(),
    customerName: b.customerName,
    customerId: b.customerId || null,
    package: canonicalPackage(b.package),
    amount: Number(b.amount) || 0,
    paid: Number(b.paid) || 0,
    date: b.date || todayISO(),
    notes: b.notes || "",
    tripStartDate: b.tripStartDate || null,
    tripEndDate: b.tripEndDate || null,
    feedbackRequested: false,
    docs: b.docs || { passport: false, photo: false, visa: false },
  };
  if (!store.bookings) store.bookings = [];
  store.bookings.unshift(booking);
  saveStore(store);
  res.json(booking);
});

app.patch("/api/bookings/:id", (req, res) => {
  const bk = (store.bookings || []).find((b) => b.id === req.params.id);
  if (!bk) return res.status(404).json({ error: "not found" });
  const body = { ...(req.body || {}) };
  if ("package" in body) body.package = canonicalPackage(body.package);
  if ("paid" in body) body.paid = Number(body.paid) || 0;
  if ("amount" in body) body.amount = Number(body.amount) || 0;
  Object.assign(bk, body);
  saveStore(store);
  res.json(bk);
});

// Saved package list (the dropdown in the booking form).
app.post("/api/packages", (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  const list = getPackages();
  if (!list.some((p) => normPkgKey(p.name) === normPkgKey(name))) list.push({ id: "pk" + Date.now(), name });
  saveStore(store);
  res.json(list);
});

app.delete("/api/packages/:id", (req, res) => {
  store.packages = getPackages().filter((p) => p.id !== req.params.id);
  saveStore(store);
  res.json(store.packages);
});

app.delete("/api/bookings/:id", (req, res) => {
  store.bookings = (store.bookings || []).filter((b) => b.id !== req.params.id);
  saveStore(store);
  res.json({ ok: true });
});

function computeRevenueSummary(periodDays) {
  const cutoff = Date.now() - periodDays * 86400000;
  const inPeriod = (store.bookings || []).filter((b) => new Date(b.date).getTime() >= cutoff);
  const total = inPeriod.reduce((s, b) => s + Number(b.amount || 0), 0);
  return { total, count: inPeriod.length };
}

// ---------------------------------------------------------------------------
// Editable competitor list (GET exposed via /api/state already).
// ---------------------------------------------------------------------------
app.post("/api/competitors", (req, res) => {
  const { username } = req.body || {};
  if (!username) return res.status(400).json({ error: "username is required" });
  if (!store.competitors) store.competitors = [...DEFAULT_COMPETITORS];
  const clean = username.replace(/^@/, "").trim();
  if (!store.competitors.includes(clean)) store.competitors.push(clean);
  saveStore(store);
  res.json(store.competitors);
});

app.delete("/api/competitors/:username", (req, res) => {
  store.competitors = (store.competitors || DEFAULT_COMPETITORS).filter((u) => u !== req.params.username);
  saveStore(store);
  res.json(store.competitors);
});

// ---------------------------------------------------------------------------
// Data export — a full JSON snapshot Nawaf can download, so the data isn't
// only ever living in one cloud store.
// ---------------------------------------------------------------------------
app.get("/api/export", (req, res) => {
  // Deliberately exclude internal/sensitive implementation details — the
  // Outlook refresh token and raw push subscriptions aren't useful to export
  // and shouldn't leave the server.
  const { outlookRefreshToken, pushSubscriptions, gmMessages, ...exportable } = store;
  res.set("Content-Disposition", `attachment; filename="loop-backup-${todayISO()}.json"`);
  res.json(exportable);
});

function getUpcomingPaymentReminders() {
  const now = new Date();
  const todayDay = now.getDate();
  const monthKeyNow = `${now.getFullYear()}-${now.getMonth() + 1}`;
  return (store.recurringPayments || []).filter((r) => {
    if (r.lastRemindedMonth === monthKeyNow) return false; // already flagged this month
    const daysUntilDue = r.dueDayOfMonth - todayDay;
    return daysUntilDue >= 0 && daysUntilDue <= 3;
  });
}

// Bookings whose trip ended in the last 2 days — worth asking the customer
// for a review/feedback while the experience is still fresh.
function getPostTripFollowups() {
  const now = Date.now();
  return (store.bookings || []).filter((b) => {
    if (!b.tripEndDate || b.feedbackRequested) return false;
    const daysSinceEnd = (now - new Date(b.tripEndDate).getTime()) / 86400000;
    return daysSinceEnd >= 0 && daysSinceEnd <= 2;
  });
}

// Bookings departing within a week that still have a document checklist gap.
function getBookingsMissingDocs() {
  const now = Date.now();
  return (store.bookings || []).filter((b) => {
    if (!b.tripStartDate || !b.docs) return false;
    const daysUntilTrip = (new Date(b.tripStartDate).getTime() - now) / 86400000;
    if (daysUntilTrip < 0 || daysUntilTrip > 7) return false;
    return Object.values(b.docs).some((v) => !v);
  });
}

// --- Packages, receivables, trip alerts -----------------------------------
const DOC_LABELS = { passport: "الجواز", photo: "الصورة", visa: "التأشيرة" };
const docLabel = (k) => DOC_LABELS[k] || k;

// Loose key so "عمرة اقتصادية" / "عمره اقتصاديه" / "عمرة  اقتصادية" count as one package.
function normPkgKey(name) {
  return String(name || "").trim().toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي")
    .replace(/\s+/g, " ");
}
function getPackages() {
  if (!Array.isArray(store.packages)) {
    // first run: seed the list from package names already used in bookings
    const seen = new Map();
    (store.bookings || []).forEach((b) => {
      const n = String(b.package || "").trim();
      if (n && !seen.has(normPkgKey(n))) seen.set(normPkgKey(n), n);
    });
    store.packages = [...seen.values()].map((name, i) => ({ id: "pk" + (Date.now() + i), name }));
    saveStore(store);
  }
  return store.packages;
}
// Map any typed package name onto the saved list's spelling when it matches.
function canonicalPackage(name) {
  const n = String(name || "").trim();
  if (!n) return "";
  const hit = getPackages().find((p) => normPkgKey(p.name) === normPkgKey(n));
  return hit ? hit.name : n;
}

// Bookings with money still owed. Bookings saved before "paid" existed have
// no value recorded, so they're left out instead of being shown as unpaid.
function getOutstandingBookings() {
  return (store.bookings || [])
    .filter((b) => typeof b.paid === "number" && Number(b.amount || 0) - b.paid > 0.5)
    .map((b) => ({ ...b, remaining: Math.round((Number(b.amount || 0) - b.paid) * 100) / 100 }));
}

// Daily device alert for trips within a week that still miss documents
// and/or still have a balance due. One push per booking per day.
async function sendTripAlerts() {
  const now = Date.now();
  const today = todayISO();
  let sent = 0;
  for (const b of store.bookings || []) {
    if (!b.tripStartDate) continue;
    const days = Math.ceil((new Date(b.tripStartDate).getTime() - now) / 86400000);
    if (days < 0 || days > 7) continue;
    if (b.tripAlertDay === today) continue;
    const missing = b.docs ? Object.entries(b.docs).filter(([, v]) => !v).map(([k]) => docLabel(k)) : [];
    const owed = typeof b.paid === "number" ? Number(b.amount || 0) - b.paid : 0;
    if (!missing.length && owed <= 0.5) continue;
    const when = days === 0 ? "اليوم" : days === 1 ? "بكرة" : `بعد ${days} أيام`;
    const parts = [];
    if (missing.length) parts.push(`ناقص: ${missing.join("، ")}`);
    if (owed > 0.5) parts.push(`باقي عليه ${Math.round(owed)} د.إ`);
    await sendPushToAll(`✈️ رحلة ${b.customerName} ${when}`, parts.join(" · ")).catch(() => {});
    b.tripAlertDay = today;
    sent++;
  }
  if (sent) saveStore(store);
  return sent;
}

function markPaymentsReminded(reminders) {
  const now = new Date();
  const monthKeyNow = `${now.getFullYear()}-${now.getMonth() + 1}`;
  reminders.forEach((r) => { r.lastRemindedMonth = monthKeyNow; });
  if (reminders.length) saveStore(store);
}

// All state-changing actions are exposed as GET with query params (not
// conventional REST, but GET requests have proven reliable end-to-end while
// POST consistently failed from the browser on this host — see chat-test).
// ---------------------------------------------------------------------------
// Async job pattern — every browser-facing request now returns *instantly*
// with a job id; the slow work (Claude calls) runs in the background and the
// frontend polls a fast status endpoint until it's done. This exists because
// long-lived fetchWithTimeout() calls from the browser to this host were failing
// outright, while instant requests and direct URL navigation both worked —
// so we simply stop making the browser hold a connection open for a while.
// ---------------------------------------------------------------------------
const jobs = new Map(); // id -> { status: 'pending'|'done'|'error', result, error }
let jobCounter = 0;

// `agent` is the Arabic name of the agent doing the work, when the job is an
// agent's — a failure then also reaches Nawaf on Telegram.
function startJob(fn, agent) {
  const id = String(++jobCounter);
  jobs.set(id, { status: "pending" });
  fn()
    .then((result) => jobs.set(id, { status: "done", result }))
    .catch((e) => {
      jobs.set(id, { status: "error", error: e.message || "internal error" });
      if (agent) notifyAgentError(agent, e);
    });
  // Jobs are small and short-lived; drop them from memory after a while so
  // this never grows unbounded.
  setTimeout(() => jobs.delete(id), 10 * 60 * 1000);
  return id;
}

app.get("/api/job/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ status: "error", error: "job not found or expired" });
  res.json(job);
});

app.get("/api/chat", async (req, res) => {
  const message = (req.query.message || "").toString().trim();
  if (!message) return res.status(400).json({ error: "message is required" });
  // In a voice call the reply is read aloud, so ask for a short spoken answer:
  // faster to write, faster to turn into audio, and nicer to listen to.
  const voice = req.query.voice === "1";
  const prompt = voice
    ? `${message}\n\n[ملاحظة النظام: هذه مكالمة صوتية — سيُقرأ ردّك بصوت عالٍ. ردّ بكلام طبيعي مختصر (٢-٤ جمل)، بدون جداول أو قوائم أو رموز أو روابط. إن طُلبت إحاطة أو تقرير فاذكر أهم ٣ نقاط فقط باختصار.]`
    : message;
  const id = startJob(() => runGM(prompt, voice ? message : undefined), GM_NAME);
  res.json({ jobId: id });
});

// POST variant that carries an image — GET/query-string can't hold a base64
// photo, so this exists alongside the plain-text GET route above.
app.post("/api/chat-image", async (req, res) => {
  const message = (req.body?.message || "").toString().trim();
  const images = req.body?.images || (req.body?.image ? [req.body.image] : []);
  if (!images.length || images.some((img) => !img?.data || !img?.mediaType)) {
    return res.status(400).json({ error: "at least one valid image is required" });
  }
  const id = startJob(() => runGM(message, message || `📎 ${images.length > 1 ? images.length + " صور" : "صورة"}`, images), GM_NAME);
  res.json({ jobId: id });
});

// Invoice photo → structured payment fields (job-queue, same pattern as
// chat/department image endpoints).
// Speak a GM reply with an EchoNova Emirati voice (job-queue, same pattern
// as chat — the sync call can take a few seconds for longer replies).
app.post("/api/tts", (req, res) => {
  const text = (req.body?.text || "").toString();
  if (!text.trim()) return res.status(400).json({ error: "text is required" });
  if (!ECHONOVA_API_KEY) return res.status(503).json({ error: "tts not configured" });
  const jobId = startJob(() => synthesizeSpeech(text));
  res.json({ jobId });
});

app.get("/api/tts/voices", async (req, res) => {
  try {
    const voices = await listEchoNovaVoices();
    res.json(voices.map((v) => ({ id: v.id, name: v.name, displayName: v.displayName, language: v.language, gender: v.gender })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Voice clip → text (job-queue, same pattern as TTS). Body: { audio: { data, mediaType } }
app.post("/api/stt", (req, res) => {
  const audio = req.body?.audio;
  if (!audio?.data) return res.status(400).json({ error: "audio is required" });
  if (!ECHONOVA_API_KEY) return res.status(503).json({ error: "stt not configured" });
  const jobId = startJob(() => transcribeSpeech(audio));
  res.json({ jobId });
});

app.post("/api/invoices/scan", async (req, res) => {
  const image = req.body?.image;
  if (!image?.data || !image?.mediaType) return res.status(400).json({ error: "image is required" });
  const id = startJob(() => scanInvoiceImage(image));
  res.json({ jobId: id });
});

app.get("/api/department/:id", async (req, res) => {
  const { id } = req.params;
  const message = (req.query.message || "").toString().trim();
  if (!DEPTS[id]) return res.status(404).json({ error: "unknown department" });
  if (!message) return res.status(400).json({ error: "message is required" });
  const jobId = startJob(async () => {
    const responseText = await callDepartment(id, message);
    appendDeptLog(id, message, responseText);
    return { reply: responseText };
  }, DEPTS[id].name);
  res.json({ jobId });
});

// POST variant that carries an image (e.g. an invoice or ID card) to a
// specific department.
app.post("/api/department/:id/image", async (req, res) => {
  const { id } = req.params;
  const message = (req.body?.message || "").toString().trim();
  const images = req.body?.images || (req.body?.image ? [req.body.image] : []);
  if (!DEPTS[id]) return res.status(404).json({ error: "unknown department" });
  if (!images.length || images.some((img) => !img?.data || !img?.mediaType)) {
    return res.status(400).json({ error: "at least one valid image is required" });
  }
  const jobId = startJob(async () => {
    const responseText = await callDepartment(id, message, images);
    appendDeptLog(id, message || `📎 ${images.length > 1 ? images.length + " صور" : "صورة"}`, responseText);
    return { reply: responseText };
  }, DEPTS[id].name);
  res.json({ jobId });
});

app.get("/api/briefing/daily", async (req, res) => {
  try {
    if (store.dailyBriefing?.day === todayKey()) return res.json(store.dailyBriefing);
    const fresh = await generateDailyBriefing();
    res.json(fresh);
  } catch (e) {
    notifyAgentError(req.path.includes("secretary") ? "السكرتيرة" : GM_NAME, e);
    res.status(500).json({ error: e.message || "internal error" });
  }
});

app.get("/api/briefing/daily/refresh", (req, res) => {
  const jobId = startJob(() => generateDailyBriefing(), GM_NAME);
  res.json({ jobId });
});

app.get("/api/briefing/secretary", async (req, res) => {
  try {
    if (store.secretaryBriefing?.day === todayKey()) return res.json(store.secretaryBriefing);
    const fresh = await generateSecretaryBriefing();
    res.json(fresh);
  } catch (e) {
    notifyAgentError(req.path.includes("secretary") ? "السكرتيرة" : GM_NAME, e);
    res.status(500).json({ error: e.message || "internal error" });
  }
});

app.get("/api/briefing/secretary/refresh", (req, res) => {
  const jobId = startJob(() => generateSecretaryBriefing(), "السكرتيرة");
  res.json({ jobId });
});

app.get("/api/competitor-report", (req, res) => {
  res.json(store.competitorReport || null);
});

app.get("/api/competitor-report/refresh", (req, res) => {
  const jobId = startJob(() => generateCompetitorReport(), DEPTS.strategy.name);
  res.json({ jobId });
});

app.get("/api/price-history/refresh", (req, res) => {
  const jobId = startJob(() => generateMonthlyPricePoint(), DEPTS.strategy.name);
  res.json({ jobId });
});

app.get("/api/reports/:period/refresh", (req, res) => {
  const { period } = req.params;
  if (!["weekly", "monthly"].includes(period)) return res.status(400).json({ error: "period must be weekly or monthly" });
  const jobId = startJob(() => generatePeriodicReport(period), DEPTS.finance.name);
  res.json({ jobId });
});

app.get("/api/forecast/seasonal/refresh", (req, res) => {
  const jobId = startJob(() => generateSeasonalForecast(), DEPTS.strategy.name);
  res.json({ jobId });
});

app.get("/api/marketing/content/refresh", (req, res) => {
  const jobId = startJob(() => generateMarketingContent(), DEPTS.marketing.name);
  res.json({ jobId });
});

app.get("/api/reset", (req, res) => {
  // The payments ledger lives apart from the store and is kept: delete
  // entries one by one from the accounting page instead.
  const keep = store.ledgerMigrated ? store.payments : null;
  store = JSON.parse(JSON.stringify(EMPTY_STORE));
  if (keep) { store.ledgerMigrated = true; store.payments = keep; }
  saveStore(store);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Scheduled jobs — this is the actual "runs while you're asleep" part.
// 3:00 UTC = 7:00 AM Gulf Standard Time (UTC+4).
// ---------------------------------------------------------------------------
// 04:00 UTC = 8:00 AM Gulf Standard Time (UTC+4). Order matters: the strategy
// department's competitor report is produced first, then the GM writes the
// morning briefing on top of it (which also puts the briefing into the GM's
// own conversation history, so it can discuss it later in the day).
// The 8 AM run, kept as a promise so the 9 AM Telegram report waits for it
// instead of generating a second briefing if it's still going.
let morningRun = null;
cron.schedule("0 4 * * *", () => {
  morningRun = runMorningJobs().finally(() => { morningRun = null; });
  return morningRun;
});

async function runMorningJobs() {
  console.log("[cron] generating competitor report…");
  try { await generateCompetitorReport(); } catch (e) { cronFail("competitor report", e); }
  console.log("[cron] generating daily briefing…");
  try { await generateDailyBriefing(); } catch (e) { cronFail("daily briefing", e); }
  console.log("[cron] generating secretary briefing…");
  try { await generateSecretaryBriefing(); } catch (e) { cronFail("secretary briefing", e); }
  if (new Date().getDate() === 1) {
    console.log("[cron] generating monthly price point…");
    try { await generateMonthlyPricePoint(); } catch (e) { cronFail("price point", e); }
    console.log("[cron] generating monthly financial report…");
    try { await generatePeriodicReport("monthly"); } catch (e) { cronFail("monthly report", e); }
    console.log("[cron] generating seasonal forecast…");
    try { await generateSeasonalForecast(); } catch (e) { cronFail("seasonal forecast", e); }
  }
  // Sunday is the start of the business week in the Gulf.
  if (new Date().getDay() === 0) {
    console.log("[cron] generating weekly financial report…");
    try { await generatePeriodicReport("weekly"); } catch (e) { cronFail("weekly report", e); }
    console.log("[cron] generating weekly marketing content…");
    try { await generateMarketingContent(); } catch (e) { cronFail("marketing content", e); }
  }
}

// Nawaf's 9 AM Telegram report: the Secretary's briefing, then the GM's full
// briefing. Both are written at 8 AM; anything missing (server was asleep,
// a step failed) is written now. Sent once a day unless forced (/report).
async function sendTelegramMorningReport({ force = false } = {}) {
  if (!telegram.enabled) return "telegram disabled";
  await storeReady;
  if (morningRun) await morningRun.catch(() => {});
  const day = todayKey();
  if (!force && store.telegramReportDay === day) return "already sent";
  let sec = store.secretaryBriefing?.day === day ? store.secretaryBriefing : null;
  if (!sec) sec = await generateSecretaryBriefing().catch((e) => { cronFail("secretary briefing (9am)", e); return null; });
  if (store.competitorReport?.day !== day) await generateCompetitorReport().catch((e) => cronFail("competitor report (9am)", e));
  let gm = store.dailyBriefing?.day === day ? store.dailyBriefing : null;
  if (!gm) gm = await generateDailyBriefing().catch((e) => { cronFail("daily briefing (9am)", e); return null; });

  const date = new Date().toLocaleDateString("ar-AE", { timeZone: "Asia/Dubai", weekday: "long", day: "numeric", month: "long" });
  await telegram.sendMessage(`☀️ <b>تقرير الصباح</b> — ${telegram.escapeHtml(date)}`);
  await tgSendReply(`## 📋 إحاطة السكرتير\n\n${sec?.text || "تعذّر تجهيز إحاطة السكرتير اليوم."}`);
  await tgSendReply(`## 🎯 إحاطة المدير العام${gm?.depts?.length ? `\n(استشار: ${gm.depts.map((d) => DEPTS[d]?.name || d).join("، ")})` : ""}\n\n${gm?.text || "تعذّر تجهيز إحاطة المدير العام اليوم."}`);
  store.telegramReportDay = day;
  saveStore(store);
  return "sent";
}

// 05:00 UTC = 9:00 AM Gulf time — the Telegram morning report, then device
// alerts for trips in the coming week.
cron.schedule("0 5 * * *", async () => {
  try { console.log("[cron] telegram morning report:", await sendTelegramMorningReport()); }
  catch (e) { cronFail("telegram morning report", e); }
  try { const n = await sendTripAlerts(); console.log(`[cron] trip alerts sent: ${n}`); }
  catch (e) { cronFail("trip alerts", e); }
  // Sunday, the start of the Gulf business week: last week's Claude spend per agent.
  if (new Date().toLocaleDateString("en-US", { timeZone: "Asia/Dubai", weekday: "short" }) === "Sun" && telegram.enabled) {
    try { await telegram.sendMessage(tgWeeklyCostText()); } catch (e) { cronFail("weekly cost", e); }
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Loop GM server running on port ${PORT}`);
  startTelegram().catch((e) => console.error("[telegram] startup failed:", telegram.redact(e.message)));
});
