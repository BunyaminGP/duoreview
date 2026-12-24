const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const readline = require("node:readline");

const uuid = (s) => typeof s === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);
const canonical = (p) => {
  try { p = fs.realpathSync(p); } catch { p = path.resolve(p); }
  return process.platform === "win32" ? p.toLowerCase() : p;
};

// Yalnız next_action çağrısına ait araç cevabındaki etiket sahiplik kanıtıdır.
function taggedReply(output, tag) {
  try {
    const reply = typeof output === "string" ? JSON.parse(output) : output;
    return Array.isArray(reply?.content) && reply.content.some((part) => {
      if (part.type !== "text") return false;
      try { return JSON.parse(part.text).session_tag === tag; } catch { return false; }
    });
  } catch { return false; }
}

async function findCodexSession({ tag, startedAt }, projectDir, root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions")) {
  if (!uuid(tag) || !Number.isFinite(startedAt)) return null;
  const candidates = [];
  async function walk(dir, depth) {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) await walk(file, depth + 1);
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
        const stat = await fs.promises.stat(file);
        if (stat.mtimeMs >= startedAt) candidates.push({ file, size: stat.size });
      }
      if (candidates.length > 128) throw new Error("Too many session candidates");
    }
  }
  try {
    await walk(root, 0);
    const matches = new Set();
    for (const { file, size } of candidates) {
      const oversized = size > 32 * 1024 * 1024;
      const input = fs.createReadStream(file, { encoding: "utf8", end: Math.max(0, size - 1) });
      const lines = readline.createInterface({ input, crlfDelay: Infinity });
      let id = null, matched = false;
      const calls = new Set();
      try {
        for await (const line of lines) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          const p = row.payload;
          if (row.type === "session_meta" && uuid(p?.id) && typeof p.cwd === "string" && canonical(p.cwd) === canonical(projectDir)) id = p.id;
          // Eksik tarama sahiplik kanıtı sayılmaz: bu projenin taranamayacak kadar büyük oturumunda yeni oturum açılır.
          // Başka projenin büyük oturumu ise aramayı durdurmaz.
          if (oversized && row.type === "session_meta") {
            if (id) return null;
            break;
          }
          if (row.type === "event_msg" && p?.type === "item_completed" && p.thread_id === id) {
            const item = p.item;
            if (item?.type === "McpToolCall" && item.server === "duoreview" && item.tool === "next_action" && item.status === "completed" && taggedReply(item.result, tag)) matched = true;
          }
          if (row.type !== "response_item") continue;
          if (p?.type === "function_call" && p.name === "mcp__duoreview__next_action") calls.add(p.call_id);
          if (p?.type === "function_call_output" && calls.has(p.call_id) && taggedReply(p.output, tag)) matched = true;
        }
      } finally { lines.close(); input.destroy(); }
      if (id && matched) matches.add(id);
    }
    return matches.size === 1 ? [...matches][0] : null;
  } catch { return null; }
}

/** Dosyada metin geçiyor mu (parça parça okunur; parça sınırına denk gelen metin de bulunur). */
async function fileHas(file, text) {
  const needle = Buffer.from(text);
  let rest = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    const buf = Buffer.concat([rest, chunk]);
    if (buf.includes(needle)) return true;
    rest = buf.subarray(Math.max(0, buf.length - needle.length));
  }
  return false;
}

/**
 * agy konuşması: <kimlik>.db (ve henüz dosyaya işlenmemiş kısmı .db-wal). Etiket yalnız next_action cevabında gider ve her
 * başlatmada yenidir: hangi konuşmada geçiyorsa o konuşma bizimdir. Birden çok konuşmada geçiyorsa kanıt sayılmaz.
 */
async function findAgySession({ tag, startedAt }, root = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations")) {
  if (!uuid(tag) || !Number.isFinite(startedAt)) return null;
  try {
    const matches = new Set();
    for (const name of await fs.promises.readdir(root)) {
      const id = name.replace(/\.db(-wal)?$/, "");
      if (id === name || !uuid(id) || matches.has(id)) continue;
      const file = path.join(root, name);
      if ((await fs.promises.stat(file)).mtimeMs >= startedAt && await fileHas(file, tag)) matches.add(id);
    }
    return matches.size === 1 ? [...matches][0] : null;
  } catch { return null; }
}

/** Kimliğini kendisi üreten ajanlar: oturum, başlatırken verilen etiketle sonradan bulunur. */
const TAGGED = ["codex", "gemini"];

function createSessionStore(dir) {
  const file = path.join(dir, "sessions.json");
  let records = {};
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const agent of ["claude", ...TAGGED]) {
      const r = saved?.[agent];
      if (uuid(r?.id)) records[agent] = { id: r.id };
      else if (TAGGED.includes(agent) && uuid(r?.tag) && Number.isFinite(r.startedAt)) records[agent] = { tag: r.tag, startedAt: r.startedAt };
    }
  } catch {}
  const save = (next) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + ".tmp", JSON.stringify(next));
    fs.renameSync(file + ".tmp", file);
    records = next;
  };
  return {
    resumable: () => ({ claude: !!records.claude?.id, codex: !!records.codex?.id, gemini: !!records.gemini?.id }),
    prepare(agent, fresh = false) {
      const id = fresh ? null : records[agent]?.id;
      return { resume: !!id, sessionId: id || (agent === "claude" ? crypto.randomUUID() : undefined),
        sessionTag: TAGGED.includes(agent) ? crypto.randomUUID() : undefined, startedAt: Date.now() };
    },
    started(agent, opts) {
      save({ ...records, [agent]: opts.sessionId ? { id: opts.sessionId } : { tag: opts.sessionTag, startedAt: opts.startedAt } });
    },
    forget(agent) { const next = { ...records }; delete next[agent]; save(next); },
    async discover(projectDir, root, agyRoot) {
      let found = false;
      for (const agent of TAGGED) {
        const pending = records[agent];
        if (!pending?.tag) continue;
        const id = agent === "codex" ? await findCodexSession(pending, projectDir, root) : await findAgySession(pending, agyRoot);
        if (!id || records[agent] !== pending) continue;
        save({ ...records, [agent]: { id } });
        found = true;
      }
      return found;
    },
  };
}

module.exports = { createSessionStore, findCodexSession, findAgySession };
