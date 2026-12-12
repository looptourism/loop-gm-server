// ---------------------------------------------------------------------------
// Where the payments ledger is kept.
//
// With Upstash configured: its own Redis hash (one field per entry), apart
// from the big "loop-gm-store" record, so saving one payment writes only that
// payment and can never overwrite the others. Invoice photos sit in their own
// keys, so the entries stay small. Every write is awaited and a failure is
// reported to the caller, never silently dropped.
//
// Without Upstash (local runs, tests): a JSON file.
// ---------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");

const DEFAULT_KEY = "loop-gm-ledger";

function createLedgerStore({ url, token, fetchFn = globalThis.fetch, key = DEFAULT_KEY, file, timeoutMs = 15000 } = {}) {
  const remote = !!(url && token);
  const imgKey = (id) => `${key}:img:${id}`;

  async function cmd(args) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchFn(url.replace(/\/+$/, ""), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      let data = null;
      try { data = await res.json(); } catch { /* not JSON */ }
      if (!res.ok || !data || data.error) throw new Error(`Upstash ${args[0]} failed: ${data?.error || `HTTP ${res.status}`}`);
      return data.result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // --- local file mode ---
  let local = null;
  function readLocal() {
    if (local) return local;
    try { local = JSON.parse(fs.readFileSync(file, "utf8")); } catch { local = { entries: {}, images: {}, backups: {} }; }
    return local;
  }
  function writeLocal() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(local), "utf8");
  }

  return {
    remote,

    // All entries. Throws if the store can't be read — the caller must not
    // treat that as "the ledger is empty".
    async load() {
      if (!remote) return Object.values(readLocal().entries);
      const flat = (await cmd(["HGETALL", key])) || [];
      const out = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        try { out.push(JSON.parse(flat[i + 1])); } catch { console.error(`[ledger] entry ${flat[i]} is not valid JSON; skipped`); }
      }
      return out;
    },

    async put(entry) {
      if (!entry || !entry.id) throw new Error("entry needs an id");
      if (!remote) { readLocal().entries[entry.id] = entry; writeLocal(); return; }
      await cmd(["HSET", key, entry.id, JSON.stringify(entry)]);
    },

    async remove(id) {
      if (!remote) { const l = readLocal(); delete l.entries[id]; delete l.images[id]; writeLocal(); return; }
      await cmd(["HDEL", key, id]);
      await cmd(["DEL", imgKey(id)]).catch((e) => console.error(`[ledger] image of ${id} not deleted: ${e.message}`));
    },

    async putImage(id, dataUrl) {
      if (!remote) { readLocal().images[id] = dataUrl; writeLocal(); return; }
      await cmd(["SET", imgKey(id), dataUrl]);
    },

    async getImage(id) {
      if (!remote) return readLocal().images[id] || null;
      return cmd(["GET", imgKey(id)]);
    },

    async removeImage(id) {
      if (!remote) { delete readLocal().images[id]; writeLocal(); return; }
      await cmd(["DEL", imgKey(id)]);
    },

    // A one-time copy kept before the ledger moves: written only if no copy
    // under that name exists yet (Redis SET … NX), so it is never replaced.
    async backupOnce(name, text) {
      if (!remote) { const l = readLocal(); if (!l.backups[name]) { l.backups[name] = text; writeLocal(); } return; }
      await cmd(["SET", name, text, "NX"]);
    },
  };
}

// "data:image/jpeg;base64,…" → { type, buffer }, or null for anything else.
function parseDataUrl(s) {
  const m = /^data:(image\/(?:png|jpeg|jpg|webp|heic|gif)|application\/pdf);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(s || ""));
  if (!m) return null;
  return { type: m[1] === "image/jpg" ? "image/jpeg" : m[1], buffer: Buffer.from(m[2], "base64") };
}

module.exports = { createLedgerStore, parseDataUrl, DEFAULT_KEY };
