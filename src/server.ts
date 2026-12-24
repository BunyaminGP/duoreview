#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { openDb, AGENTS, MAX_REVIEW_ROUNDS, MAX_OPEN_THREADS, type Agent } from "./db.js";
import { t as tr } from "./i18n.js";
import { snapshot, projectDir } from "./git.js";
import { taskChanges, changedSinceSubmit } from "./changes.js";
import {
  all, one, run, tx, logEvent, captainOf, reviewMode, reviewable, quota, getMeta,
  claimable, nextAction, compact, briefing, kickoffOf, planned, total, setMeta, kickoffNote, postsOf, myTurn,
  openThread, addPost, teamOf, others, reviewerOf, runStart, findings, reviewPacket, diffPart, type Task, type Thread, type Review,
  crossStage, claimsOf, ledger, wasDelivered, refId, consensusDone, type Assessment, type Claim,
} from "./flow.js";

const me = process.env.AGENT_ID as Agent | undefined;
if (!me || !AGENTS.includes(me)) {
  console.error(tr("needAgentId"));
  process.exit(1);
}
if (!process.env.DUOREVIEW_DIR) {
  console.error(tr("needDataDir"));
  process.exit(1);
}
const db = openDb(process.env.DUOREVIEW_DIR);
const delivered = new Set<number | string>(); // bu oturumda gönderilen görev tarifleri, notlar, mesajlar (süreç = ajan oturumu)
let briefed = false; // kurallar oturumun ilk next_action cevabıyla bir kez gider

// Cevaplar tek satır JSON: girinti ve boş alan token harcar.
const reply = (data: unknown) => ({
  content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data) }],
});
const fail = (msg: string) => ({ ...reply(`${tr("errPrefix")}: ${msg}`), isError: true });
const log = (text: string) => logEvent(db, me, text);

function claim(t: Task) {
  run(db, "UPDATE tasks SET status='WORKING', owner=?, updated_at=datetime('now') WHERE id=?", me, t.id);
  log(tr("evStarted", { id: t.id, title: t.title }));
  delivered.add(t.id);
  const acceptance = JSON.parse(t.acceptance) as string[];
  const f = findings(db, t.id); // başka ajandan devralınan görevin açık bulguları
  return { id: t.id, title: t.title, spec: t.description, touches: JSON.parse(t.touches), acceptance: acceptance.length ? acceptance : undefined, fix: f?.text, unmet: f?.unmet };
}
/** Diff tabanı: üstlenme anındaki çalışma ağacı. Git işlemi kilidi tutmasın diye işlem (tx) bittikten sonra alınır. */
const setBase = (id: number) => {
  const base = snapshot();
  if (base) run(db, "UPDATE tasks SET base=? WHERE id=? AND base IS NULL", base, id);
};
/** Sıradaki adım. CLAIM ise görevi burada üstlenir; flow.nextAction saf kalır (hakem de onu çağırır). */
const next = (): Record<string, any> => {
  let claimed: number | undefined;
  const r = tx(db, () => {
    const a = nextAction(db, me);
    if (a.action !== "CLAIM") return compact(db, a, delivered, me);
    claimed = a.task.id as number;
    return { action: "FINISH_WORK", ...claim(one<Task>(db, "SELECT * FROM tasks WHERE id=?", claimed)!) };
  });
  if (claimed !== undefined) setBase(claimed);
  return r;
};

const verifyTimeout = () => Number(getMeta(db, "verify_timeout", "900")) * 1000;
/** Ajanlar aynı klasörü paylaşır: iki doğrulama komutu aynı anda çalışırsa (port, derleme klasörü) birbirini düşürür. */
let locks = 0;
async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const mine = `${process.pid}:${++locks}`;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
  const deadline = Date.now() + verifyTimeout();
  while (Date.now() < deadline) {
    const got = tx(db, () => {
      const holder = getMeta(db, "verify_lock", "");
      if (holder && alive(Number(holder.split(":")[0]))) return false;
      setMeta(db, "verify_lock", mine);
      return true;
    });
    if (got) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  try { return await fn(); }
  finally { run(db, "DELETE FROM meta WHERE key='verify_lock' AND value=?", mine); }
}
/** Kullanıcının tanımladığı doğrulama komutu (ör. npm test). Ajan değiştiremez: meta tablosunu yalnız uygulama yazar. */
function verify(cmd: string): Promise<{ ok: boolean; cmd: string; code: number | null; ms: number; out: string; timedOut?: boolean }> {
  const started = Date.now();
  return new Promise((resolve) => {
    let out = "", timedOut = false;
    const p = spawn(cmd, { cwd: projectDir(), shell: true, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    // Yalnız kabuk değil bütün süreç ağacı kapatılır; kalan alt süreç çıktıyı açık tutsa da sonuç beklemez.
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32") execFile("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true }, () => {});
      else try { process.kill(-p.pid!, "SIGKILL"); } catch {}
      setTimeout(() => finish(null), 3000);
    }, verifyTimeout());
    const finish = (code: number | null) => {
      clearTimeout(timer);
      p.stdout.destroy(); p.stderr.destroy();
      resolve({ ok: code === 0 && !timedOut, cmd, code, ms: Date.now() - started, out, timedOut: timedOut || undefined });
    };
    const take = (d: Buffer) => { out = (out + d.toString()).slice(-3000); };
    p.stdout.on("data", take);
    p.stderr.on("data", take);
    p.on("error", (e) => { out += String(e); });
    p.on("close", finish);
  });
}
/** Başarılı mutasyonun cevabı sıradaki adımı da taşır: ajan ayrıca next_action çağırmaz. */
const done = (data: Record<string, any> = {}) => reply({ ...data, next: next() });
/** tx içinden dönen sonuç: hata ise olduğu gibi, değilse commit sonrası next eklenerek. */
const chain = (r: ReturnType<typeof fail> | Record<string, any>) => ("isError" in r ? r as ReturnType<typeof fail> : done(r));

// Sürümün tek kaynağı package.json (dist/ bir üst klasörde).
const version = (() => {
  try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string; }
  catch { return "0.0.0"; }
})();
const server = new McpServer({ name: "duoreview", version });

// Ajan başına sayaç (meta tablosu): araç çağrısı sayısı, giden ve gelen karakter. Token değildir.
const bump = (key: string, n: number) => run(db,
  "INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+excluded.value", `${key}:${me}`, String(n));
const tool = ((...args: any[]) => {
  const handler = args.pop();
  return (server.tool as any)(...args, async (input: unknown, extra: unknown) => {
    const r = await handler(input, extra);
    bump("calls", 1);
    bump("chars_in", JSON.stringify(input ?? {}).length);
    bump("chars_out", r.content[0].text.length);
    return r;
  });
}) as typeof server.tool;

tool("next_action", tr("dNextAction"), {},
  async () => {
    const a = next();
    if (briefed) return reply(a);
    briefed = true;
    const tag = process.env.DUOREVIEW_SESSION_TAG;
    return reply({ ...a, rules: briefing(db, me),
      ...(me !== "claude" && tag && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(tag) ? { session_tag: tag } : {}) });
  });

tool(
  "post_tasks",
  tr("dPostTasks"),
  {
    tasks: z.array(z.object({
      key: z.string().max(40).optional(),
      title: z.string(),
      description: z.string().default(""),
      touches: z.array(z.string()).default([]),
      acceptance: z.array(z.string()).default([]),
      assignee: z.enum(AGENTS as [Agent, ...Agent[]]).optional(),
      depends_on: z.array(z.union([z.number(), z.string()])).default([]),
    })),
  },
  async ({ tasks }) => {
    if (captainOf(db) !== me) return fail(tr("onlyCaptain", { captain: captainOf(db) }));
    const joint = kickoffOf(db) !== "solo";
    const first = total(db) === 0 && !planned(db);
    if (joint && first && nextAction(db, me).action !== "PLAN") return fail(tr("kickoffFirst"));
    const team = teamOf(db);
    const outside = [...new Set(tasks.map((t) => t.assignee).filter((a) => a && !team.includes(a)))];
    if (outside.length) return fail(tr("notInTeamAssignee", { who: outside.join(", "), team: team.join(", ") }));
    // Aynı plandaki görevlere key ile bağlanılır (id'leri henüz yok); sayı mevcut bir görevin id'sidir.
    const keys = tasks.map((t) => t.key);
    const dup = keys.find((k, i) => k && keys.indexOf(k) !== i);
    if (dup) return fail(tr("dupKey", { key: dup }));
    const deps = tasks.map((t, i) => t.depends_on.map((d) => {
      const j = typeof d === "string" ? keys.indexOf(d) : -1;
      if (j >= 0) return j < i ? { local: j } : { bad: d };
      const id = Number(d);
      return Number.isInteger(id) ? { id } : { bad: d };
    }));
    const bad = deps.flat().filter((d) => "bad" in d).map((d) => (d as { bad: string | number }).bad);
    if (bad.length) return fail(tr("badDepKey", { keys: bad.join(", ") }));
    const missing = [...new Set(deps.flat().flatMap((d) => ("id" in d ? [d.id!] : [])))].filter((id) => !one(db, "SELECT id FROM tasks WHERE id=?", id));
    if (missing.length) return fail(tr("badDeps", { ids: missing.join(", ") }));
    // İş başlamadan önceki durum: komut zaten geçmiyorsa kaptan planı ona göre yapar, eski hata kimsenin değişikliğine yazılmaz.
    const cmd = getMeta(db, "verify", "").trim();
    let baseline: { ok: boolean; code: number | null; out: string } | undefined;
    if (first && tasks.length && cmd) {
      baseline = await exclusive(async () => (planned(db) ? undefined : verify(cmd)));
      // Beklerken istemcinin süresi dolup aynı plan ikinci kez gönderilmiş olabilir
      if (planned(db) || !baseline) return fail(tr("alreadyPlanned"));
      setMeta(db, "verify_baseline", JSON.stringify({ cmd, ok: baseline.ok, code: baseline.code, out: baseline.out.slice(-1000) }));
      if (!baseline.ok) log(tr("evBaselineFails", { code: String(baseline.code) }));
    }
    const { ids, per } = tx(db, () => {
      const ids: number[] = [];
      tasks.forEach((t, i) => {
        const dependsOn = deps[i].map((d) => ("local" in d ? ids[d.local!] : d.id!));
        ids.push(Number(run(db, "INSERT INTO tasks(title, description, touches, acceptance, assignee, depends_on) VALUES (?,?,?,?,?,?)",
          t.title, t.description, JSON.stringify(t.touches), JSON.stringify(t.acceptance), t.assignee ?? null, JSON.stringify(dependsOn)).lastInsertRowid));
      });
      setMeta(db, "planned", "1");
      const per = Object.fromEntries(team.map((a) => [a, all<Task>(db, "SELECT id FROM tasks WHERE id>? AND assignee=?", runStart(db), a).length]));
      // Ortak kipte ilk plan ortağın onayından geçer: iş bölümü tek kişinin kararı olmasın.
      if (joint && first && tasks.length) {
        const lines = tasks.map((t, i) => {
          const after = deps[i].map((d) => "#" + ("local" in d ? ids[d.local!] : d.id));
          return `#${ids[i]} ${t.title} → ${t.assignee ?? "?"}${t.touches.length ? ` [${t.touches.join(", ")}]` : ""}${after.length ? ` ← ${after.join(" ")}` : ""}`;
        });
        openThread(db, { kind: "plan", topic: tr("topicPlan"), by: me, blocking: true, text: [...lines, tr("planDetail")].join("\n") });
      }
      return { ids, per };
    });
    log(tasks.length ? tr("evTasksAdded", { n: tasks.length }) : tr("evNoTasks"));
    const counts = Object.values(per);
    const uneven = Math.max(...counts) - Math.min(...counts) > 1;
    const untouched = ids.filter((_, i) => !tasks[i].touches.length);
    const vague = ids.filter((_, i) => !tasks[i].acceptance.length);
    const warn = [
      baseline && !baseline.ok && tr("baselineFails", { cmd, out: baseline.out.slice(-1000) }),
      vague.length && tr("noAcceptance", { ids: vague.map((id) => "#" + id).join(" ") }),
      uneven && tr("unbalanced", { split: team.map((a) => `${a} ${per[a]}`).join(", ") }),
      untouched.length && tr("noTouches", { ids: untouched.map((id) => "#" + id).join(" ") }),
    ].filter(Boolean).join(" ");
    return done({ ids, per, quota: quota(db), warn: warn || undefined });
  },
);

tool("drop_task", tr("dDropTask"), { id: z.number() }, async ({ id }) => {
  if (captainOf(db) !== me) return fail(tr("onlyCaptainShort"));
  if (one(db, "SELECT 1 FROM tasks t, json_each(t.depends_on) d WHERE d.value=?", id)) return fail(tr("isDependency", { id }));
  if (!run(db, "DELETE FROM tasks WHERE id=? AND status='TODO'", id).changes) return fail(tr("notTodoOrMissing"));
  log(tr("evDropped", { id }));
  return reply("ok");
});

tool("assign_task", tr("dAssignTask"),
  { id: z.number(), assignee: z.enum(AGENTS as [Agent, ...Agent[]]) },
  async ({ id, assignee }) => {
    if (captainOf(db) !== me) return fail(tr("onlyCaptainShort"));
    if (!teamOf(db).includes(assignee)) return fail(tr("notInTeamAssignee", { who: assignee, team: teamOf(db).join(", ") }));
    const r = run(db, "UPDATE tasks SET assignee=?, updated_at=datetime('now') WHERE id=? AND status='TODO'", assignee, id);
    if (!r.changes) return fail(tr("notTodoOrMissing"));
    log(tr("evAssigned", { id, who: assignee }));
    return reply("ok");
  },
);

tool("status", tr("dStatus"),
  { detail: z.boolean().optional(), id: z.number().optional(), diff: z.number().int().min(0).optional() },
  async ({ detail, id, diff }) => {
    if (id !== undefined) {
      const t = one<Task>(db, "SELECT * FROM tasks WHERE id=?", id);
      if (!t) return fail(tr("noTask"));
      if (diff !== undefined) return reply(diffPart(t, diff));
      const last = one<{ reviewer: string; verdict: string; comment: string }>(db,
        "SELECT reviewer,verdict,comment FROM reviews WHERE task_id=? ORDER BY id DESC", id);
      const acceptance = JSON.parse(t.acceptance) as string[];
      return reply({ id, title: t.title, status: t.status, who: t.owner ?? t.assignee ?? undefined, spec: t.description,
        touches: JSON.parse(t.touches), acceptance: acceptance.length ? acceptance : undefined, depends_on: JSON.parse(t.depends_on),
        summary: t.summary ?? undefined, verify: t.verify ? JSON.parse(t.verify) : undefined, last });
    }
    const rows = all<Task>(db, "SELECT id,title,status,assignee,owner,rounds,summary FROM tasks ORDER BY id");
    const lines = rows.map((t) => {
      let l = `${t.id}|${t.status}|${t.owner ?? t.assignee ?? "-"}|${t.rounds || ""}|${t.title.slice(0, 50)}`;
      if (detail) {
        l += `|${(t.summary ?? "").replace(/\s+/g, " ").slice(0, 140)}`;
        const r = one<{ reviewer: string; verdict: string; comment: string }>(db,
          "SELECT reviewer,verdict,comment FROM reviews WHERE task_id=? ORDER BY id DESC", t.id);
        if (r) l += `|${tr("lastLabel")}:${r.reviewer}:${r.verdict}:${r.comment.replace(/\s+/g, " ").slice(0, 160)}`;
      }
      return l;
    });
    return reply(`${me}/${tr("captainLabel")}:${captainOf(db)}/${reviewMode(db)}\n${tr("colHeader")}\n${lines.join("\n")}`);
  });

tool("claim_task", tr("dClaimTask"),
  { id: z.number() },
  async ({ id }) => {
    const r = tx(db, () => {
      const t = one<Task>(db, "SELECT * FROM tasks WHERE id=?", id);
      if (!t) return fail(tr("noTask"));
      const why = claimable(db, me, t);
      if (why) return fail(why);
      return reply(claim(t));
    });
    if (!("isError" in r)) setBase(id);
    return r;
  },
);

tool("submit_task", tr("dSubmitTask"),
  { id: z.number(), summary: z.string(), files: z.array(z.string()).default([]) },
  async ({ id, summary, files }) => {
    const t = one<Task>(db, "SELECT * FROM tasks WHERE id=? AND owner=? AND status IN ('WORKING','REWORK')", id, me);
    if (!t) return fail(tr("notYours"));
    const cmd = getMeta(db, "verify", "").trim();
    const check = cmd ? await exclusive(() => verify(cmd)) : undefined;
    if (check && !check.ok) {
      run(db, "UPDATE tasks SET verify=? WHERE id=?", JSON.stringify(check), id);
      log(tr("evVerifyFailed", { id, code: String(check.code) }));
      const baseline = JSON.parse(getMeta(db, "verify_baseline", "null")) as { cmd: string; ok: boolean; out: string } | null;
      // Ortak klasörde yarım kalmış bir düzenleme de komutu düşürebilir: ajan ortağın dosyasını "düzeltmeye" kalkmasın
      const busy = all<Task>(db, "SELECT id, owner FROM tasks WHERE status IN ('WORKING','REWORK') AND owner<>?", me).map((x) => `#${x.id} (${x.owner})`);
      return fail(tr("verifyFailed", { cmd, code: check.timedOut ? tr("timedOut", { s: verifyTimeout() / 1000 }) : String(check.code), out: check.out }) +
        (busy.length ? "\n" + tr("verifyShared", { tasks: busy.join(", ") }) : "") +
        (baseline?.cmd === cmd && !baseline.ok ? "\n" + tr("verifyOldFailure", { out: baseline.out }) : ""));
    }
    const skipped: string[] = [];
    const head = t.base ? snapshot(undefined, skipped) : null;
    const { diff, unclaimed, tests, delta } = taskChanges(db, t, head, files);
    const r = run(db,
      `UPDATE tasks SET status='REVIEW', summary=?, files=?, head=?, diff=?, unclaimed=?, tests=?, delta=?, skipped=?, packet_to=NULL, verify=?, updated_at=datetime('now')
       WHERE id=? AND owner=? AND status IN ('WORKING','REWORK')`,
      summary, JSON.stringify(files), head, diff, JSON.stringify(unclaimed), JSON.stringify(tests), JSON.stringify(delta), skipped.slice(0, 5).join("; ") || null,
      check ? JSON.stringify({ ok: true, cmd, ms: check.ms }) : null, id, me);
    if (!r.changes) return fail(tr("notYours"));
    log(tr("evSubmitted", { id }));
    return done({ unclaimed: unclaimed.length ? unclaimed : undefined });
  },
);

tool("review_task",
  tr("dReviewTask"),
  {
    id: z.number(),
    verdict: z.enum(["approve", "approve_with_notes", "request_changes"]),
    severity: z.enum(["blocker", "major", "minor"]).optional(),
    comment: z.string(),
    checks: z.array(z.object({ ok: z.boolean(), evidence: z.string(), blocked: z.boolean().optional() })).optional(),
    alternative: z.string().max(4000).optional(),
  },
  async ({ id, verdict, severity, comment, checks, alternative }) => {
    const approving = verdict !== "request_changes";
    const now = approving && one<Task>(db, "SELECT head FROM tasks WHERE id=?", id)?.head ? snapshot() : null; // git işlemi kilidi tutmasın
    return chain(tx(db, () => {
    const t = one<Task>(db, "SELECT * FROM tasks WHERE id=?", id);
    if (!t || t.status !== "REVIEW") return fail(tr("notInReview"));
    if (t.owner === me) return fail(tr("ownWork"));
    if (reviewerOf(db, t) !== me) return fail(tr("notYourReview", { who: reviewerOf(db, t) }));
    if (!reviewable(db, t)) return fail(tr("reviewClosed"));
    const packet = (error: string) => {
      run(db, "UPDATE tasks SET packet_to=? WHERE id=?", me, id);
      return { ...reply({ error, ...reviewPacket(db, id), spec: t.description, acceptance: JSON.parse(t.acceptance) }), isError: true };
    };
    // Hüküm bu gönderimin kanıtına verilir: paketi almamış ya da dosyaları sonradan değişmiş görev onaylanamaz.
    if (t.packet_to !== me) return packet(tr("readPacket"));
    const stale = approving ? changedSinceSubmit(db, t, now) : [];
    // Denetlenemeyen güncellik "değişmedi" sayılmaz: inceleyici önce uyarılır, sonra yalnız notlu onay verebilir ve bu olaylara yazılır
    if (!stale) {
      const warned = getMeta(db, `unverified:${id}`, "") === t.head;
      setMeta(db, `unverified:${id}`, t.head!);
      if (!warned || verdict === "approve") return fail(tr("staleUnknown"));
      log(tr("evUnverified", { id }));
    }
    if (stale?.length) {
      const c = taskChanges(db, t, now, JSON.parse(t.files ?? "[]"));
      run(db, "UPDATE tasks SET head=?, diff=?, unclaimed=?, tests=?, verify=? WHERE id=?", now, c.diff, JSON.stringify(c.unclaimed), JSON.stringify(c.tests),
        t.verify ? JSON.stringify({ ...JSON.parse(t.verify), stale: true }) : null, id);
      log(tr("evStale", { id, files: stale.slice(0, 5).join(", ") }));
      return packet(tr("changedAfterSubmit", { files: stale.join(", ") }));
    }
    // Kabul kriterleri sırayla, kanıtıyla işaretlenir; karşılanmayan kriterle onay verilmez.
    // blocked: ortam yüzünden denetlenemedi (ör. projenin testleri bu Python'da çalışmıyor); kanıtı denenen komut ve hatasıdır, onayı engellemez.
    const acceptance = JSON.parse(t.acceptance) as string[];
    if (acceptance.length) {
      if (checks?.length !== acceptance.length) return fail(tr("needChecks", { n: acceptance.length }));
      const empty = checks.findIndex((c) => !c.evidence.trim());
      if (empty >= 0) return fail(tr("needEvidence", { n: empty + 1 }));
      const unmet = checks.findIndex((c) => !c.ok && !c.blocked);
      if (unmet >= 0 && approving) return fail(tr("unmetCriterion", { n: unmet + 1 }));
      if (verdict === "approve" && checks.every((c) => c.blocked)) return fail(tr("allBlocked"));
    } else if (approving && !comment.trim()) return fail(tr("needBasis"));
    if (approving && (severity === "blocker" || severity === "major")) return fail(tr("severeApprove", { severity }));
    if (!approving) {
      if (!comment.trim()) return fail(tr("needReason"));
      if (severity !== "blocker" && severity !== "major") {
        return fail(tr("needSeverity"));
      }
    }
    run(db, "INSERT INTO reviews(task_id, reviewer, verdict, severity, comment, checks, alternative) VALUES (?,?,?,?,?,?,?)",
      id, me, verdict, severity ?? null, comment, checks ? JSON.stringify(checks) : null, alternative?.trim() || null);
    if (approving) {
      run(db, "UPDATE tasks SET status='DONE', updated_at=datetime('now') WHERE id=?", id);
      log(verdict === "approve" ? tr("evApproved", { id }) : tr("evApprovedNotes", { id }));
      return {};
    }
    const rounds = t.rounds + 1;
    const status = rounds >= MAX_REVIEW_ROUNDS ? "DISPUTE" : "REWORK";
    run(db, "UPDATE tasks SET status=?, rounds=?, updated_at=datetime('now') WHERE id=?", status, rounds, id);
    log(tr("evChanges", { id, round: rounds, max: MAX_REVIEW_ROUNDS, dispute: status === "DISPUTE" ? tr("evDisputeSuffix") : "" }));
    return { result: status === "DISPUTE" ? tr("disputeReply") : `REWORK ${rounds}/${MAX_REVIEW_ROUNDS}` };
    }));
  },
);

tool("send_prompt",
  tr("dSendPrompt"),
  { text: z.string().min(1).max(2000), to: z.enum(AGENTS as [Agent, ...Agent[]]).optional() },
  async ({ text, to }) => {
    if (to && (to === me || !teamOf(db).includes(to))) return fail(tr("badRecipient", { team: others(db, me).join(", ") }));
    const recipients = to ? [to] : others(db, me);
    for (const r of recipients) run(db, "INSERT INTO messages(sender, recipient, kind, text) VALUES (?,?, 'prompt', ?)", me, r, text);
    log(tr("evPrompt", { partner: recipients.join(", "), text: text.slice(0, 80) }));
    return reply("ok");
  },
);

tool("triage", tr("dTriage"),
  {
    review: z.number(),
    decision: z.enum(["adopt", "reject"]),
    reason: z.string().min(1).max(2000),
    assignee: z.enum(AGENTS as [Agent, ...Agent[]]).optional(),
  },
  async ({ review, decision, reason, assignee }) => chain(tx(db, () => {
    if (captainOf(db) !== me) return fail(tr("onlyCaptainShort"));
    const r = one<Review & { title: string; owner: Agent; touches: string; acceptance: string }>(db,
      `SELECT r.*, t.title, t.owner, t.touches, t.acceptance FROM reviews r JOIN tasks t ON t.id=r.task_id
       WHERE r.id=? AND r.alternative IS NOT NULL AND r.triage IS NULL`, review);
    if (!r) return fail(tr("noAlternative"));
    const team = teamOf(db);
    if (assignee && !team.includes(assignee)) return fail(tr("notInTeamAssignee", { who: assignee, team: team.join(", ") }));
    run(db, "UPDATE reviews SET triage=?, triage_note=? WHERE id=?", decision === "adopt" ? "adopted" : "rejected", reason, review);
    if (decision === "reject") {
      log(tr("evAltRejected", { id: r.task_id, reason: reason.slice(0, 80) }));
      return {};
    }
    // Öneriyi en iyi bilen öneren inceleyicidir; yeni görevi o yapar, inceleme sırası yine sahibinden sonrakidir.
    const who = assignee ?? (team.includes(r.reviewer as Agent) ? r.reviewer : null);
    const id = Number(run(db,
      "INSERT INTO tasks(title, description, touches, acceptance, assignee, origin) VALUES (?,?,?,?,?,?)",
      tr("altTitle", { id: r.task_id, title: r.title }), `${r.alternative}\n\n${reason}`, r.touches, r.acceptance, who, review).lastInsertRowid);
    log(tr("evAltAdopted", { id: r.task_id, task: id }));
    return { task: id };
  })),
);

tool("read_inbox", tr("dReadInbox"), {}, async () => tx(db, () => {
  const msgs = all<{ id: number; sender: string; text: string }>(db,
    "SELECT id,sender,text FROM messages WHERE recipient=? AND read=0 ORDER BY id", me);
  for (const m of msgs) run(db, "UPDATE messages SET read=1 WHERE id=?", m.id);
  return reply(msgs.map(({ sender, text }) => ({ sender, text })));
}));

tool("post_note", tr("dPostNote"),
  {
    text: z.string().min(1).max(12000), title: z.string().max(120).default(""),
    claims: z.array(z.object({ text: z.string().min(1).max(1500), evidence: z.string().max(1500).default("") })).max(20).optional(),
  },
  async ({ text, title, claims }) => chain(tx(db, () => {
    const kickoff = kickoffOf(db) !== "solo" && total(db) === 0 && !planned(db) && !kickoffNote(db, me);
    const cross = kickoff && kickoffOf(db) === "cross";
    if (cross && !claims?.length) return fail(tr("needClaims"));
    if (!cross && claims?.length) return fail(tr("claimsOnlyCross"));
    const note = Number(run(db, "INSERT INTO notes(author, kind, title, text) VALUES (?,?,?,?)", me, kickoff ? "kickoff" : "note", title, text).lastInsertRowid);
    const ids = (claims ?? []).map((c) => "C" + run(db, "INSERT INTO claims(note_id, author, text, original, evidence) VALUES (?,?,?,?,?)",
      note, me, c.text, c.text, c.evidence).lastInsertRowid);
    log(kickoff ? tr("evKickoffNote") + (ids.length ? ` (N${note}: ${ids.join(" ")})` : "") : tr("evNote", { title: title || text.slice(0, 60) }));
    if (kickoff && others(db, me).every((a) => kickoffNote(db, a))) {
      if (cross) logEvent(db, "app", tr("evCrossOpen", { n: claimsOf(db).length }));
      else logEvent(db, "app", tr("evKickoffOpen", { id: openThread(db, { kind: "kickoff", topic: tr("topicKickoff"), by: captainOf(db), blocking: true }) }));
    }
    return { note: "N" + note, claims: ids.length ? ids : undefined };
  })),
);

// ---- çapraz inceleme ------------------------------------------------------
/** Bu aşamada benden beklenen iddialar; aşama başka ise null. */
const pendingFor = (phase: "assess" | "rebut") => {
  const st = crossStage(db);
  if (kickoffOf(db) !== "cross" || st.phase !== phase) return null;
  return { round: st.round, claims: new Set(st.pending.filter((p) => p.agent === me).map((p) => p.claim)) };
};
/** Araç girdisindeki iddia kimliklerini çözer; geçersiz, tekrarlı ya da sırası bende olmayan varsa hata metni. */
const pickClaims = (raw: (number | string)[], mine: Set<number>) => {
  const ids = raw.map((v) => refId(v, "C"));
  const bad = raw.filter((_, i) => !mine.has(ids[i]) || ids.indexOf(ids[i]) !== i);
  return bad.length ? { error: tr("notYourClaims", { ids: bad.join(", "), mine: [...mine].map((i) => "C" + i).join(", ") }) } : { ids };
};

tool("assess", tr("dAssess"),
  {
    items: z.array(z.object({
      claim: z.union([z.number(), z.string()]),
      verdict: z.enum(["agree", "disagree", "unsure", "alternative"]),
      text: z.string().min(1).max(3000),
      evidence: z.string().max(2000).default(""),
    })).min(1).max(60),
  },
  async ({ items }) => chain(tx(db, () => {
    const p = pendingFor("assess");
    if (!p) return fail(tr("notAssessPhase"));
    const pick = pickClaims(items.map((i) => i.claim), p.claims);
    if ("error" in pick) return fail(pick.error!);
    // Ajan iddiayı (2. turdan itibaren savunmayı da) sunucudan almış olmalı: hüküm gerçekten teslim edilen metne verilir.
    const rebuttals = pick.ids.map((id) => p.round > 1
      ? one<{ id: number }>(db, "SELECT id FROM rebuttals WHERE claim_id=? AND round=?", id, p.round - 1)!.id : null);
    const undelivered = [...pick.ids.map((id) => "C" + id), ...rebuttals.filter((r) => r !== null).map((r) => "R" + r)]
      .filter((item) => !wasDelivered(db, me, item));
    if (undelivered.length) return fail(tr("notDelivered", { ids: undelivered.join(", ") }));
    const thin = items.findIndex((i) => (i.verdict === "agree" || i.verdict === "disagree") && !i.evidence.trim());
    if (thin >= 0) return fail(tr("needAssessEvidence", { id: "C" + pick.ids[thin] }));
    const out = items.map((i, k) => "A" + run(db,
      "INSERT INTO assessments(claim_id, reviewer, round, verdict, text, evidence, reply_to) VALUES (?,?,?,?,?,?,?)",
      pick.ids[k], me, p.round, i.verdict, i.text, i.evidence, rebuttals[k]).lastInsertRowid);
    log(tr("evAssessed", { round: p.round, list: items.map((i, k) => `C${pick.ids[k]}:${i.verdict}`).join(" ") }));
    return { ids: out };
  })),
);

tool("rebut", tr("dRebut"),
  {
    items: z.array(z.object({
      claim: z.union([z.number(), z.string()]),
      action: z.enum(["defend", "revise", "withdraw"]),
      text: z.string().min(1).max(3000),
      evidence: z.string().max(2000).default(""),
      revised: z.string().max(1500).optional(),
    })).min(1).max(30),
  },
  async ({ items }) => chain(tx(db, () => {
    const p = pendingFor("rebut");
    if (!p) return fail(tr("notRebutPhase"));
    const pick = pickClaims(items.map((i) => i.claim), p.claims);
    if ("error" in pick) return fail(pick.error!);
    const noRevision = items.findIndex((i) => i.action === "revise" && !i.revised?.trim());
    if (noRevision >= 0) return fail(tr("needRevised", { id: "C" + pick.ids[noRevision] }));
    // Savunma, sahibine gerçekten teslim edilen itirazlara yazılır ve onlara bağlanır.
    const objections = pick.ids.map((id) => all<Assessment>(db,
      "SELECT id FROM assessments WHERE claim_id=? AND round=? AND verdict<>'agree' ORDER BY id", id, p.round).map((a) => a.id));
    const undelivered = objections.flat().map((a) => "A" + a).filter((item) => !wasDelivered(db, me, item));
    if (undelivered.length) return fail(tr("notDelivered", { ids: undelivered.join(", ") }));
    const out = items.map((i, k) => {
      if (i.action === "revise") run(db, "UPDATE claims SET text=? WHERE id=?", i.revised!.trim(), pick.ids[k]);
      return "R" + run(db, "INSERT INTO rebuttals(claim_id, author, round, action, text, evidence, reply_to) VALUES (?,?,?,?,?,?,?)",
        pick.ids[k], me, p.round, i.action, i.text, i.evidence, JSON.stringify(objections[k])).lastInsertRowid;
    });
    log(tr("evRebutted", { round: p.round, list: items.map((i, k) => `C${pick.ids[k]}:${i.action}`).join(" ") }));
    return { ids: out };
  })),
);

const REF_TABLES: Record<string, string> = { N: "notes", C: "claims", A: "assessments", R: "rebuttals" };
tool("post_consensus", tr("dPostConsensus"),
  {
    decisions: z.array(z.object({
      kind: z.enum(["accepted", "rejected", "unresolved", "missing_evidence", "verification"]),
      claim: z.union([z.number(), z.string()]).optional(),
      text: z.string().min(1).max(2000),
      refs: z.array(z.string()).max(20).default([]),
    })).min(1).max(80),
  },
  async ({ decisions }) => chain(tx(db, () => {
    if (captainOf(db) !== me) return fail(tr("onlyCaptainShort"));
    if (kickoffOf(db) !== "cross" || crossStage(db).phase !== "consensus" || consensusDone(db)) return fail(tr("notConsensusPhase"));
    const claims = claimsOf(db).map((c: Claim) => c.id);
    const ids = decisions.map((d) => (d.claim === undefined ? null : refId(d.claim, "C")));
    const unknown = ids.filter((id) => id !== null && !claims.includes(id));
    if (unknown.length) return fail(tr("badRefs", { refs: unknown.map((i) => "C" + i).join(", ") }));
    // Her iddia tam bir kez kabul, ret ya da çözülemedi kararı alır; eksik kanıt ve doğrulama maddeleri ek olarak yazılır.
    const verdictOf = (id: number) => decisions.filter((d, i) => ids[i] === id && ["accepted", "rejected", "unresolved"].includes(d.kind)).length;
    const uncovered = claims.filter((id) => verdictOf(id) !== 1);
    if (uncovered.length) return fail(tr("consensusCoverage", { ids: uncovered.map((i) => "C" + i).join(", ") }));
    const badRef = decisions.flatMap((d) => d.refs).find((r) => {
      const table = REF_TABLES[r.trim()[0]?.toUpperCase()];
      const id = table ? refId(r, r.trim()[0]) : NaN;
      return !table || !one(db, `SELECT 1 FROM ${table} WHERE id=?`, id);
    });
    if (badRef) return fail(tr("badRefs", { refs: badRef }));
    const out = decisions.map((d, i) => "D" + run(db, "INSERT INTO decisions(kind, claim_id, text, refs, author) VALUES (?,?,?,?,?)",
      d.kind, ids[i], d.text, JSON.stringify(d.refs.map((r) => r.trim().toUpperCase())), me).lastInsertRowid);
    setMeta(db, "consensus", "1");
    const count = (k: string) => decisions.filter((d) => d.kind === k).length;
    log(tr("evConsensus", { accepted: count("accepted"), rejected: count("rejected"), unresolved: count("unresolved"),
      missing: count("missing_evidence"), verification: count("verification") }));
    return { ids: out };
  })),
);

tool("read_claims", tr("dReadClaims"), {}, async () => {
  // Bağımsızlık: herkes analizini yazana dek ortakların iddiaları, hüküm turu bitene dek o turun ortak hükümleri gizli.
  const st = crossStage(db);
  const allIn = teamOf(db).every((a) => kickoffNote(db, a));
  const book = ledger(db)
    .filter((c) => allIn || c.by === me)
    .map((c) => ({ ...c, assessments: c.assessments.filter((x) => x.by === me || st.phase !== "assess" || x.round < st.round) }));
  return reply({ phase: st.phase === "consensus" ? (consensusDone(db) ? "decided" : "consensus") : `${st.phase}:${st.round}`, claims: book });
});

tool("discuss", tr("dDiscuss"),
  { thread: z.number(), stance: z.enum(["agree", "object", "propose"]), text: z.string().min(1).max(6000) },
  async ({ thread, stance, text }) => chain(tx(db, () => {
    const th = one<Thread>(db, "SELECT * FROM threads WHERE id=? AND status='OPEN'", thread);
    if (!th) return fail(tr("noThread"));
    if (!myTurn(db, th, me)) return fail(tr("notYourTurn"));
    const r = addPost(db, th, me, stance, text);
    log(tr("evPost", { id: th.id, stance }));
    if (r.outcome) logEvent(db, "app", tr(r.outcome === "agreed" ? "evThreadAgreed" : "evThreadSplit", { id: th.id }));
    return r.outcome ? { result: `CLOSED:${r.outcome}` } : { left: r.left };
  })),
);

tool("open_thread", tr("dOpenThread"),
  { topic: z.string().min(1).max(160), text: z.string().min(1).max(6000), task: z.number().optional() },
  async ({ topic, text, task }) => tx(db, () => {
    const mine = all<Thread>(db, "SELECT id FROM threads WHERE status='OPEN' AND kind='free' AND opened_by=?", me).length;
    if (mine >= MAX_OPEN_THREADS) return fail(tr("tooManyThreads", { n: mine }));
    const id = openThread(db, { kind: "free", topic, by: me, taskId: task, text });
    log(tr("evThreadOpened", { id, topic }));
    return reply({ thread: id });
  }),
);

tool("read_thread", tr("dReadThread"), { id: z.number().optional() }, async ({ id }) => {
  if (id === undefined) {
    return reply(all<Thread>(db, "SELECT * FROM threads ORDER BY id")
      .map((th) => `${th.id}|${th.kind}|${th.outcome ?? th.status}|${th.topic}`).join("\n"));
  }
  const th = one<Thread>(db, "SELECT * FROM threads WHERE id=?", id);
  if (!th) return fail(tr("noThread"));
  const notes = th.kind === "kickoff"
    ? all<{ author: string; text: string }>(db, "SELECT author,text FROM notes WHERE kind='kickoff' ORDER BY id") : undefined;
  return reply({ topic: th.topic, status: th.outcome ?? th.status, notes,
    posts: postsOf(db, th.id).map((p) => ({ by: p.author, stance: p.stance, text: p.text })) });
});

await server.connect(new StdioServerTransport());
