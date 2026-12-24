// Hakem kullanıcı adına onay vermez, yarım mesajı göndermez; ajan sessizce takılı kalmaz.
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, truncateSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { openDb } from "../dist/db.js";
import { setMeta, run } from "../dist/flow.js";

const require = createRequire(import.meta.url);
const { createReferee } = require("../app/referee.js");
const { createInputGate, isTerminalReport, draftLength } = require("../app/lifecycle.js");
const { createNotifier } = require("../app/notify.js");
const { readClaudeUsage } = require("../app/usage.js");
const { findCodexSession } = require("../app/sessions.js");

const root = mkdtempSync(join(tmpdir(), "stall-"));
let n = 0;
async function rig({ blocked = () => null, write } = {}) {
  const db = openDb(join(root, String(++n)));
  setMeta(db, "captain", "claude"); setMeta(db, "planned", "1");
  run(db, "INSERT INTO tasks(title, status, owner) VALUES ('a','WORKING','claude')");
  const r = { t: 1_000_000, sent: [], db };
  r.ref = await createReferee({ distDir: resolve("dist"), getDb: () => db, now: () => r.t, blocked,
    write: write ?? ((a, x) => { r.sent.push(x); }) });
  const holds = {};
  const inject = async () => true; inject.cancel = () => {}; inject.busy = () => false;
  r.gate = createInputGate({ isAgent: () => true, current: () => ({ write() {} }), inject, bracketed: () => true,
    awaitingApproval: (a) => r.ref.awaitingApproval(a), noteInput: (a, answered) => r.ref.noteInput(a, answered),
    setHold: () => {}, setDraft: (a, h) => { holds[a] = h; r.ref.hold(a, h); } });
  r.step = (ms = 100_000) => { r.t += ms; r.ref.tick(); return r.sent.splice(0).length; };
  r.status = () => r.ref.statuses().claude.status;
  r.ref.start("claude");
  return r;
}
const DIALOG = "Bash command\n rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";

try {
  // Onay sorusu açıkken pencere odağı, fare ya da ok tuşu soruyu unutturmaz; cevap tuşu unutturur
  {
    const r = await rig();
    r.ref.noteOutput("claude", DIALOG);
    for (const data of ["\x1b[I", "\x1b[O", "\x1b[<0;12;5M", "\x1b[A", "\t"]) {
      r.gate.write("claude", data);
      assert.equal(r.step(), 0, `hakem yazmamalı: ${JSON.stringify(data)}`);
      assert.equal(r.status(), "approval");
    }
    r.gate.write("claude", "1");
    assert.equal(r.step(), 1, "cevaptan sonra dürtme sürer");
    assert.equal(isTerminalReport("\x1b[<35;10;2m"), true);
    r.db.close();
  }
  // Düz yazı onay sorusu sanılmaz; menüler sanılır
  {
    const r = await rig();
    for (const [text, approval] of [
      ["Yes, and there are no failures.", false], ["1. Yes, the lock is held", false], ["I will update now.", false],
      ["Do you want to keep the old API?", false], ["Bitti. Would you like to see more?", false],
      [DIALOG, true], ["❯ 2. No, and tell Claude what to do", true], ["Do you want to allow this? (y/n)", true],
      ["Would you like to run this?\n 1. Yes, proceed\n 2. No", true], ["Allow this command?  Yes   No", true],
      ["Do you trust the files in this folder?\n1. Yes, continue", true], ["Enter to select · ↑/↓ to navigate", true],
      ["Would you like to run this?\n  Yes\n  No", true], ["Do you want to proceed?❯YesNo, and tell Claude", true], ["Run it?\n❯ Yes\n  Never", true],
      ["Allow calling this tool?\n> Yes, allow tool call\n  No, deny tool call", true], ["Accept this file edit?\n  Yes, accept this change\n  No, reject this change", true],
      ["Run this command?\n> Yes, allow once", true], ["> Yes klasörü alıntı", false],
      ["Approval required: rm -rf build", true], ["Do you trust this workspace?", true], ["❯ yes, devam et\nTamam, bitti.", false],
    ]) {
      r.ref.start("claude"); r.ref.noteOutput("claude", text);
      assert.equal(r.ref.awaitingApproval("claude"), approval, text);
    }
    r.db.close();
  }
  // agy durumunu OSC 7501 ile bildirir: blocked iken yazılmaz, working iken sessizlik boşta sayılmaz
  {
    const db = openDb(join(root, "agy"));
    setMeta(db, "team", "claude,gemini"); setMeta(db, "captain", "claude"); setMeta(db, "planned", "1");
    run(db, "INSERT INTO tasks(title, status, owner) VALUES ('a','WORKING','gemini'), ('b','WORKING','claude')");
    let t = 1_000_000; const sent = [];
    const ref = await createReferee({ distDir: resolve("dist"), getDb: () => db, now: () => t, write: (a, x) => { sent.push(a); } });
    const step = (a, ms = 100_000) => { t += ms; ref.tick(); return sent.splice(0).filter((x) => x === a).length; };
    const osc = (s, end = "\x07") => `\x1b]7501;state=${s}:kind=permission:app=antigravity:msg=QQ==${end}`;
    const status = () => ref.statuses().gemini.status;
    for (const end of ["\x07", "\x1b\\"]) for (let cut = 0; cut <= osc("blocked", end).length; cut++) {
      ref.start("gemini");
      ref.noteOutput("gemini", "Hangisi?" + osc("blocked", end).slice(0, cut)); ref.noteOutput("gemini", osc("blocked", end).slice(cut));
      assert.equal(ref.awaitingApproval("gemini"), true, `kod ${cut}. baytta bölünse de okunur`);
    }
    assert.equal(step("gemini"), 0); assert.equal(status(), "approval");
    ref.noteOutput("gemini", "Do you want to proceed?\n> Yes, allow once\n  No, deny" + osc("blocked"));
    ref.noteOutput("gemini", osc("working"));
    assert.equal(ref.awaitingApproval("gemini"), false, "cevaplanan sorunun ekrandaki metni sayılmaz");
    assert.equal(step("gemini"), 0); assert.equal(status(), "busy");
    ref.noteOutput("gemini", "bitti  esc to cancel" + osc("idle") + "Hazır");
    assert.equal(step("gemini"), 1, "çalışırken görünen 'esc to cancel' boşta onay sorusu sayılmaz");
    ref.noteOutput("gemini", osc("working"));
    assert.equal(step("gemini", 700_000), 1, "çok uzun süre sessiz kalan working bayattır");
    ref.noteOutput("gemini", "Allow calling this tool?\n> Yes, allow\n  No, deny" + osc("idle"));
    assert.equal(ref.awaitingApproval("gemini"), true, "agy bildirmese de ekrandaki soru sayılır");
    // Başka ajanın ekranındaki aynı dizi onay sorusunu unutturmaz
    ref.start("claude"); ref.noteOutput("claude", DIALOG + osc("blocked") + osc("idle"));
    assert.equal(step("claude"), 0); assert.equal(ref.awaitingApproval("claude"), true);
    db.close();
  }
  // Terminalde yarım kalan mesaj varken yazılmaz; gönderilince ya da silinince yazılır
  {
    const r = await rig();
    for (const c of "sakın") r.gate.write("claude", c);
    assert.equal(r.step(), 0); assert.equal(r.status(), "held");
    assert.equal(r.step(600_000), 0, "süresi dolup gönderilmez");
    r.gate.write("claude", "\r");
    assert.equal(r.step(), 1);
    r.gate.write("claude", "ab"); r.gate.write("claude", "\x7f"); assert.equal(r.step(), 0);
    r.gate.write("claude", "\x7f"); assert.equal(r.step(), 1);
    assert.equal(draftLength(3, "\x1b[A"), 3); assert.equal(draftLength(0, "\x1b[200~ab\x1b[201~"), 2); assert.equal(draftLength(5, "\x03"), 0);
    r.db.close();
  }
  // Çalışıp duran ajan yeniden dürtülür; hiç kıpırdamayan "stalled" olur; toplam sınır vardır
  {
    const r = await rig();
    for (let i = 1; i <= 8; i++) { assert.equal(r.step(), 1, `tur ${i}`); setMeta(r.db, "calls:claude", String(i)); }
    let more = 0;
    for (let i = 9; i <= 30; i++) { more += r.step(); setMeta(r.db, "calls:claude", String(i)); }
    assert.equal(more, 4, "aynı adımda toplam 12 dürtme");
    assert.equal(r.status(), "stalled");
    assert.equal(r.db.prepare("SELECT COUNT(*) n FROM events WHERE text LIKE '%ilerlemedi%'").get().n, 1, "olay bir kez yazılır");
    r.db.close();
  }
  // Teslim edilemeyen dürtme hak yemez; kota yenilenince hak da yenilenir
  {
    let ok = false, tries = 0, full = false;
    const r = await rig({ write: () => { tries++; return ok; }, blocked: () => (full ? "kota" : null) });
    for (let i = 0; i < 5; i++) r.step();
    assert.equal(tries, 5);
    ok = true;
    for (let i = 0; i < 5; i++) r.step();
    assert.equal(tries, 8); assert.equal(r.status(), "stalled");
    full = true; r.step(); assert.equal(r.status(), "quota");
    full = false; r.step(); assert.equal(tries, 9);
    r.db.close();
  }
  // Kullanıcıya haber: takılan, kotası dolan, kapanan ajan ve biten iş
  {
    const got = [];
    const notify = createNotifier((m) => got.push(m.body)), ctx = { focused: false, language: "en", projectDir: "x" };
    notify({ agents: { claude: { status: "stalled", flow: "REVIEW" }, codex: { status: "quota", flow: "WAIT" } }, down: ["gemini"] }, ctx);
    assert.equal(got.length, 3);
    notify({ agents: { claude: { status: "idle", flow: "ALL_DONE" }, codex: { status: "off", flow: "" } } }, ctx);
    assert.match(got.at(-1), /finished/);
    notify({ agents: { claude: { status: "off", flow: "" } } }, { ...ctx, projectDir: "y" });
    assert.equal(got.length, 4, "kapalı takım bitmiş sayılmaz");
  }
  // Yeni oturumun boş limit bilgisi bilinen limiti silmez; sıfırlanma zamanı yoksa pencere sonunda düşer
  {
    const f = join(root, "usage.json");
    const status = (rate_limits) => execFileSync(process.execPath, [resolve("app/usage-writer.cjs"), f], { input: JSON.stringify({ rate_limits }) });
    status({ five_hour: { used_percentage: 97 } }); status(null);
    const saved = JSON.parse(readFileSync(f, "utf8"));
    assert.equal(readClaudeUsage(f, saved.at).five.pct, 97);
    assert.equal(readClaudeUsage(f, saved.limits_at + 301 * 60_000).five.pct, 0);
  }
  // Başka projenin dev oturum kaydı Codex oturumunu bulmayı engellemez; bu projeninki engeller
  {
    const dir = join(root, "codex"); mkdirSync(dir);
    const tag = randomUUID(), id = randomUUID();
    const meta = (cwd, sid) => JSON.stringify({ type: "session_meta", payload: { id: sid, cwd } }) + "\n";
    writeFileSync(join(dir, "rollout-a.jsonl"), meta(root, id) +
      JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "mcp__duoreview__next_action", call_id: "c" } }) + "\n" +
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c",
        output: JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ session_tag: tag }) }] }) } }) + "\n");
    const big = join(dir, "rollout-b.jsonl");
    writeFileSync(big, meta(join(root, "baska"), randomUUID())); truncateSync(big, 33 * 1024 * 1024);
    assert.equal(await findCodexSession({ tag, startedAt: 0 }, root, dir), id);
    writeFileSync(big, meta(root, randomUUID())); truncateSync(big, 33 * 1024 * 1024);
    assert.equal(await findCodexSession({ tag, startedAt: 0 }, root, dir), null);
  }
  console.log("STALL OK");
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
