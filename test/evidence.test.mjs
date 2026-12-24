// İnceleme kanıtının doğruluğu ve onay kapıları: diff yalnız görevin işini, eksiksiz gösterir; eski ya da görülmemiş kanıta onay verilmez.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { openDb } from "../dist/db.js";
import { setMeta, one, run, addPost, openThread, needsNewRun, startNewRun, nextAction, handOver, claimable, resolveDispute, DIFF_LIMIT } from "../dist/flow.js";

/** Geçici proje ve pano; team: ajan → {call}. */
async function rig({ git = true, meta = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ev-")), project = mkdtempSync(join(tmpdir(), "ev-proj-"));
  const write = (f, s) => { mkdirSync(join(project, f, ".."), { recursive: true }); writeFileSync(join(project, f), s); };
  for (const [f, s] of Object.entries(files)) write(f, s);
  if (git) {
    const g = (...a) => execFileSync("git", a, { cwd: project, stdio: "ignore" });
    g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t"); g("config", "core.autocrlf", "false");
    g("add", "-A"); g("commit", "-qm", "base", "--allow-empty");
  }
  const db = openDb(dir);
  for (const [k, v] of Object.entries({ captain: "claude", review_mode: "immediate", planned: "1", ...meta })) setMeta(db, k, v);
  const connect = async (agent) => {
    const c = new Client({ name: agent, version: "1" });
    await c.connect(new StdioClientTransport({ command: "node", args: [resolve("dist/server.js")], stderr: "ignore",
      env: { ...process.env, AGENT_ID: agent, DUOREVIEW_DIR: dir, DUOREVIEW_PROJECT: project, DUOREVIEW_LANG: "en" } }));
    return { close: () => c.close(), call: async (name, args = {}) => {
      const r = await c.callTool({ name, arguments: args });
      try { return { err: !!r.isError, data: JSON.parse(r.content[0].text) }; } catch { return { err: !!r.isError, data: r.content[0].text }; }
    } };
  };
  const [claude, codex] = await Promise.all([connect("claude"), connect("codex")]);
  const add = (title, assignee, touches, extra = {}) => Number(run(db, "INSERT INTO tasks(title, assignee, touches, acceptance, depends_on) VALUES (?,?,?,?,?)",
    title, assignee, JSON.stringify(touches), JSON.stringify(extra.acceptance ?? []), JSON.stringify(extra.depends_on ?? [])).lastInsertRowid);
  const task = (id) => one(db, "SELECT * FROM tasks WHERE id=?", id);
  const done = async () => {
    await Promise.all([claude.close(), codex.close()]); db.close();
    for (const d of [dir, project]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { db, project, write, claude, codex, add, task, done };
}

const scenarios = {
  async "ASCII dışı ad, yeniden adlandırma, köşeli ad ve değişen test diff'te görünür"() {
    const r = await rig({ files: { "eski.js": "bir\niki\nüç\n", "test/a.test.js": "assert(1)\n", "app/[id]/page.js": "x\n" } });
    r.add("A", "claude", ["çeviri.js", "eski.js", "yeni.js", "test", "app/[id]"]);
    await r.claude.call("next_action");
    r.write("çeviri.js", "merhaba\n"); r.write("test/a.test.js", "assert(true)\n"); r.write("app/[id]/page.js", "y\n");
    renameSync(join(r.project, "eski.js"), join(r.project, "yeni.js"));
    assert.equal((await r.claude.call("submit_task", { id: 1, summary: "s" })).data.unclaimed, undefined);
    const p = (await r.codex.call("next_action")).data;
    assert.match(p.diff, /çeviri\.js[\s\S]*\+merhaba/);
    assert.match(p.diff, /deleted file[\s\S]*eski\.js/, "taşınan dosyanın silinen tarafı da görünür");
    assert.match(p.diff, /app\/\[id\]\/page\.js/);
    assert.deepEqual(p.tests_changed, ["test/a.test.js"]);
    await r.done();
  },
  async "git'e eklenemeyen dosya diff'i yok etmez; git yoksa inceleyiciye söylenir"() {
    const r = await rig({ files: { "a.txt": "x\n" } });
    r.add("A", "claude", ["a.txt"]);
    await r.claude.call("next_action");
    mkdirSync(join(r.project, "inner")); execFileSync("git", ["init", "-q"], { cwd: join(r.project, "inner") });
    r.write("inner/f", "1"); r.write("a.txt", "y\n");
    await r.claude.call("submit_task", { id: 1, summary: "s" });
    const partial = (await r.codex.call("next_action")).data;
    assert.match(partial.diff, /\+y/); assert.match(partial.diff_note, /may be incomplete.*inner\//, "eksik görüntü inceleyiciye söylenir");
    await r.done();
    const n = await rig({ git: false });
    n.add("A", "claude", ["a.txt"]);
    await n.claude.call("next_action");
    await n.claude.call("submit_task", { id: 1, summary: "s" });
    const p = (await n.codex.call("next_action")).data;
    assert.equal(p.diff, undefined); assert.match(p.diff_note, /No diff could be taken/);
    await n.done();
  },
  async "çok dosyalı ve uzun diff eksiksiz okunur"() {
    const r = await rig();
    r.add("A", "claude", ["gen"]);
    await r.claude.call("next_action");
    for (let i = 0; i < 900; i++) r.write(`gen/uzunca-bir-dosya-adi-${i}.txt`, `satir ${i}\n`);
    await r.claude.call("submit_task", { id: 1, summary: "s" });
    const p = (await r.codex.call("next_action")).data;
    assert.match(p.truncated, new RegExp(`status\\(id: 1, diff: ${DIFF_LIMIT}\\)`));
    let text = p.diff;
    for (let at = DIFF_LIMIT; at;) { const c = (await r.codex.call("status", { id: 1, diff: at })).data; text += c.diff; at = c.next; }
    assert.equal(text, r.task(1).diff);
    assert.equal(text.match(/^diff --git/gm).length, 900);
    await r.done();
  },
  async "ortağın bu arada biten işi benim diff'ime girmez; onun dosyasına dokunursam görünür"() {
    const r = await rig({ files: { "a.txt": "a\n", "b.txt": "b\n" } });
    r.add("A", "claude", ["a.txt"]); r.add("B", "codex", ["b.txt"]);
    await r.claude.call("next_action"); await r.codex.call("next_action");
    r.write("a.txt", "A2\n");
    await r.claude.call("submit_task", { id: 1, summary: "s" });
    run(r.db, "UPDATE tasks SET status='DONE' WHERE id=1");
    r.write("b.txt", "B2\n");
    assert.equal((await r.codex.call("submit_task", { id: 2, summary: "s" })).data.unclaimed, undefined);
    assert.doesNotMatch(r.task(2).diff, /a\.txt/);
    await r.claude.call("next_action");
    await r.claude.call("review_task", { id: 2, verdict: "request_changes", severity: "major", comment: "c" });
    await r.codex.call("next_action");
    r.write("a.txt", "codex bozdu\n");
    assert.deepEqual((await r.codex.call("submit_task", { id: 2, summary: "s" })).data.unclaimed, ["a.txt"]);
    await r.done();
  },
  async "aynı ajanın aynı dosyadaki ikinci işi ilki onaylanınca başlar; kapı kilitlenmez"() {
    const r = await rig({ meta: { review_mode: "after_all" }, files: { "a.txt": "0\n" } });
    r.add("A", "claude", ["a.txt"]); r.add("B", "claude", ["./a.txt"]); r.add("C", "codex", ["c.txt"]);
    await r.claude.call("next_action"); await r.codex.call("next_action");
    r.write("a.txt", "1\n");
    assert.equal((await r.claude.call("submit_task", { id: 1, summary: "s" })).data.next.action, "WAIT");
    const p = (await r.codex.call("submit_task", { id: 3, summary: "s" })).data.next;
    assert.deepEqual([p.action, p.id], ["REVIEW", 1]);
    assert.ok(!(await r.codex.call("review_task", { id: 1, verdict: "approve", comment: "a.txt:1" })).err);
    assert.equal((await r.claude.call("next_action")).data.id, 2);
    r.write("a.txt", "2\n");
    await r.claude.call("submit_task", { id: 2, summary: "s" });
    assert.match(r.task(2).diff, /-1\n\+2/);
    await r.done();
  },
  async "onay kapıları: görülmemiş paket, sonradan değişen dosya, çelişen severity, dayanaksız onay"() {
    const r = await rig({ files: { "a.txt": "0\n", "z.txt": "0\n" } });
    r.add("A", "claude", ["a.txt"]);
    await r.claude.call("next_action");
    r.write("a.txt", "1\n");
    await r.claude.call("submit_task", { id: 1, summary: "s" });
    const ok = { id: 1, verdict: "approve", comment: "a.txt:1" };
    const blind = await r.codex.call("review_task", ok);
    assert.ok(blind.err); assert.match(blind.data.error, /had not received/); assert.match(blind.data.diff, /\+1/);
    r.write("a.txt", "2\n"); r.write("z.txt", "ilgisiz\n");
    const stale = await r.codex.call("review_task", ok);
    assert.ok(stale.err); assert.match(stale.data.error, /after the submission: a\.txt, z\.txt\./); assert.match(stale.data.diff, /\+2/);
    assert.deepEqual(stale.data.unclaimed, ["z.txt"], "sahipsiz dosyanın sonradan değişmesi de görünür");
    // Başka görev sürerken incelenen diff'teki dosya yine denetlenir; diff'te olmayan sahipsiz dosya onayı kilitlemez
    r.add("B", "codex", ["b.txt"]); run(r.db, "UPDATE tasks SET status='WORKING', owner='codex' WHERE id=2");
    r.write("z.txt", "yine\n");
    assert.match((await r.codex.call("review_task", ok)).data.error, /after the submission: z\.txt\./);
    r.write("y.txt", "kimin?\n");
    assert.match((await r.codex.call("review_task", { ...ok, severity: "blocker" })).data, /cannot approve with severity=blocker/);
    assert.match((await r.codex.call("review_task", { ...ok, comment: " " })).data, /basis of the approval/);
    const a = await r.codex.call("review_task", { ...ok, verdict: "approve_with_notes", comment: "adı kısalt" });
    assert.ok(!a.err); assert.equal(r.task(1).status, "DONE");
    run(r.db, "DELETE FROM tasks WHERE id=2");
    assert.deepEqual((await r.claude.call("next_action")).data.notes, [{ task: 1, by: "codex", text: "adı kısalt" }], "notlar kaptana ulaşır");
    await r.done();
    // Güncellik denetlenemiyorsa düz onay yok
    const g = await rig({ files: { "a.txt": "0\n" } });
    g.add("A", "claude", ["a.txt"]);
    await g.claude.call("next_action"); g.write("a.txt", "1\n"); await g.claude.call("submit_task", { id: 1, summary: "s" });
    await g.codex.call("next_action");
    run(g.db, "UPDATE tasks SET head='0000000000000000000000000000000000000000'");
    const notes = { ...ok, verdict: "approve_with_notes" };
    for (const v of [notes, ok]) assert.match((await g.codex.call("review_task", v)).data, /Could not check whether files changed/);
    assert.ok(!(await g.codex.call("review_task", notes)).err, "uyarıdan sonra notlu onay geçer");
    assert.equal(one(g.db, "SELECT COUNT(*) n FROM events WHERE text LIKE '%could not be checked%'").n, 1);
    await g.done();
  },
  async "joker touches yalnız eşleşen dosyayı kapsar"() {
    const r = await rig();
    r.add("A", "claude", ["src/*.ts", "app/[id]/*.js", "pkg/*"]);
    await r.claude.call("next_action");
    for (const f of ["src/a.ts", "src/b.js", "src/alt/c.ts", "app/[id]/p.js", "pkg/x/y.md"]) r.write(f, "1\n");
    assert.deepEqual((await r.claude.call("submit_task", { id: 1, summary: "s" })).data.unclaimed, ["src/alt/c.ts", "src/b.js"]);
    await r.done();
  },
  async "iş başlamadan önce de geçmeyen doğrulama komutu kaptana ve ajana söylenir"() {
    const r = await rig({ meta: { planned: "0", kickoff: "solo", verify: "node bozuk.js" }, files: { "bozuk.js": "console.log('eski hata'); process.exit(3)\n" } });
    const tasks = [{ title: "A", assignee: "claude", touches: ["a"], acceptance: ["k"] }];
    const two = await Promise.all([r.claude.call("post_tasks", { tasks }), r.claude.call("post_tasks", { tasks })]);
    assert.deepEqual(two.map((x) => x.err).sort(), [false, true], "yinelenen plan iki kez yazılmaz");
    assert.match(two.find((x) => !x.err).data.warn, /already fails before any work[\s\S]*eski hata/);
    assert.equal(one(r.db, "SELECT COUNT(*) n FROM tasks").n, 1);
    await r.claude.call("next_action");
    assert.match((await r.claude.call("submit_task", { id: 1, summary: "s" })).data, /already failed before the work began[\s\S]*eski hata/);
    r.write("bozuk.js", "");
    assert.ok(!(await r.claude.call("submit_task", { id: 1, summary: "s" })).err);
    await r.done();
  },
  async "bulgular yeniden çalışmaya, yeniden incelemeye ve devralana taşınır"() {
    const r = await rig({ files: { "a.txt": "0\n" }, meta: { team: "claude,codex,gemini" } });
    r.add("A", "claude", ["a.txt"], { acceptance: ["k1", "k2"] });
    await r.claude.call("next_action");
    r.write("a.txt", "1\n");
    await r.claude.call("submit_task", { id: 1, summary: "s" });
    await r.codex.call("next_action");
    await r.codex.call("review_task", { id: 1, verdict: "request_changes", severity: "major", comment: "checks'e bak",
      checks: [{ ok: true, evidence: "a.txt:1" }, { ok: false, evidence: "k2 yok" }] });
    assert.equal(one(r.db, "SELECT severity FROM reviews").severity, "major");
    const rw = (await r.claude.call("next_action")).data;
    assert.deepEqual([rw.fix, rw.unmet], ["checks'e bak", [{ criterion: 2, evidence: "k2 yok" }]]);
    r.write("a.txt", "2\n");
    await r.claude.call("submit_task", { id: 1, summary: "s" });
    const p = (await r.codex.call("next_action")).data;
    assert.deepEqual([p.round, p.previous.text, p.changed_since_last], [2, "checks'e bak", ["a.txt"]]);
    assert.equal(handOver(r.db, 1, "codex"), false, "incelemedeki görev devredilmez");
    run(r.db, "UPDATE tasks SET status='DISPUTE' WHERE id=1");
    resolveDispute(r.db, 1, "rereview", "yalnız k2");
    assert.match((await r.codex.call("next_action")).data.previous.text, /codex: checks'e bak\nuser: .*yalnız k2/);
    run(r.db, "UPDATE tasks SET status='REWORK' WHERE id=1");
    assert.equal(handOver(r.db, 1, "codex"), true);
    const taken = (await r.codex.call("next_action")).data;
    assert.deepEqual([taken.action, taken.id], ["FINISH_WORK", 1]); assert.match(taken.fix, /yalnız k2/);
    await r.codex.call("submit_task", { id: 1, summary: "s" });
    assert.match(r.task(1).diff, /-0\n\+2/, "devralınan yarım iş yeni sahibinin diff'inde");
    await r.done();
  },
  async "doğrulama: zaman aşımı alt süreci beklemez, ortağın süren işi belirtilir, iki komut aynı anda çalışmaz"() {
    const r = await rig({ files: { "slow.js": "setTimeout(() => {}, 30000)\n",
      "lock.js": "const fs=require('fs');if(fs.existsSync('busy'))process.exit(7);fs.writeFileSync('busy','');setTimeout(()=>{fs.unlinkSync('busy')},700)\n" } });
    setMeta(r.db, "verify", "node slow.js"); setMeta(r.db, "verify_timeout", "1");
    r.add("A", "claude", ["a.txt"]); r.add("B", "codex", ["b.txt"]);
    await r.claude.call("next_action"); await r.codex.call("next_action");
    const started = Date.now();
    const f = await r.claude.call("submit_task", { id: 1, summary: "s" });
    assert.ok(f.err && Date.now() - started < 10_000, `${Date.now() - started} ms`);
    assert.match(f.data, /not finished after 1 s/); assert.match(f.data, /#2 \(codex\)/);
    setMeta(r.db, "verify", "node lock.js"); setMeta(r.db, "verify_timeout", "60");
    const both = await Promise.all([r.claude.call("submit_task", { id: 1, summary: "s" }), r.codex.call("submit_task", { id: 2, summary: "s" })]);
    assert.deepEqual(both.map((x) => x.err), [false, false], JSON.stringify(both));
    assert.equal(one(r.db, "SELECT value FROM meta WHERE key='verify_lock'"), undefined);
    await r.done();
  },
  async "akış: boş uzlaşma, joker touches, biten panoda yeni talimat"() {
    const r = await rig({ meta: { kickoff: "joint", brief: "ilk" } });
    const th = () => one(r.db, "SELECT * FROM threads ORDER BY id DESC");
    openThread(r.db, { kind: "kickoff", topic: "t", by: "claude", blocking: true });
    assert.equal(addPost(r.db, th(), "codex", "agree", "x").outcome, null, "kimse konuşmadan uzlaşma olmaz");
    assert.equal(addPost(r.db, th(), "claude", "agree", "x").outcome, "agreed");
    r.add("A", "claude", ["src/**/*.ts"]); r.add("B", "codex", ["src/b.ts"]);
    run(r.db, "UPDATE tasks SET status='WORKING', owner='claude' WHERE id=1");
    assert.ok(claimable(r.db, "codex", r.task(2)), "joker klasörüyle çakışır");
    run(r.db, "INSERT INTO decisions(kind, text, author) VALUES ('accepted','eski','claude')");
    assert.equal(needsNewRun(r.db, "yeni"), false, "bitmemiş iş varken baştan başlanmaz");
    run(r.db, "UPDATE tasks SET status='DONE', owner=assignee");
    assert.equal(needsNewRun(r.db, "ilk"), false);
    assert.equal(needsNewRun(r.db, "yeni"), true);
    startNewRun(r.db); setMeta(r.db, "brief", "yeni");
    assert.equal(nextAction(r.db, "claude").action, "ANALYZE");
    setMeta(r.db, "kickoff", "solo");
    const plan = (await r.claude.call("next_action")).data;
    assert.equal(plan.action, "PLAN"); assert.equal(plan.consensus, undefined, "eski talimatın kararı yeni plana sızmaz");
    const posted = (await r.claude.call("post_tasks", { tasks: [{ title: "yeni", assignee: "codex", touches: ["n"] }] })).data;
    assert.deepEqual([posted.ids, posted.per, posted.quota], [[3], { claude: 0, codex: 1 }, 1]);
    assert.match(posted.warn, /acceptance is empty: #3/);
    await r.done();
  },
};
// Senaryolar birbirinden bağımsız (ayrı proje ve pano): birlikte çalışır
const results = await Promise.allSettled(Object.values(scenarios).map((f) => f()));
const names = Object.keys(scenarios);
results.forEach((x, i) => { if (x.status === "rejected") console.error(`✗ ${names[i]}\n`, x.reason); });
if (results.some((x) => x.status === "rejected")) process.exit(1);
console.log(`EVIDENCE OK (${names.length} senaryo)`);
