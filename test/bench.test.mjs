// SWE-bench koşucusu: tur komutları, çıktı ayrıştırma ve takım döngüsü (sahte ajanla; model kotası harcamaz).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const tmp = mkdtempSync(join(tmpdir(), "bench-"));
for (const [env, f] of [["DUOREVIEW_CLAUDE_BIN", "claude"], ["DUOREVIEW_CODEX_BIN", "codex"], ["DUOREVIEW_GEMINI_BIN", "agy"]]) {
  writeFileSync(join(tmp, f), "x");
  process.env[env] = join(tmp, f);
}
const { turnCommand, parseOutput, runTeam, runSolo, runTurn } = await import("../bench/headless.mjs");
const { addUsage, compare, consistency, tokens } = await import("../bench/stats.mjs");

// ---- tur komutları ----
const base = { dataDir: join(tmp, "data"), projectDir: tmp, model: "m", effort: "low", mcp: true };
const c1 = turnCommand("claude", { ...base, session: "S", first: true });
assert.ok(c1.stdin && c1.args.includes("--mcp-config") && c1.args.includes("-p") && c1.args.includes("--dangerously-skip-permissions"));
assert.deepEqual(c1.args.slice(-2), ["--session-id", "S"]);
assert.deepEqual(turnCommand("claude", { ...base, session: "S", first: false }).args.slice(-2), ["--resume", "S"]);
assert.ok(!turnCommand("claude", { ...base, mcp: false, session: "S", first: true }).args.includes("--mcp-config"), "tek ajan MCP'siz");
const x1 = turnCommand("codex", { ...base, session: null, first: true });
assert.equal(x1.args[0], "exec");
assert.equal(x1.args.at(-1), "-", "istem stdin'den");
assert.ok(x1.args.includes('sandbox_mode="workspace-write"') && !x1.args.includes("--dangerously-bypass-approvals-and-sandbox"), "Codex varsayılan olarak kendi sandbox'ında");
assert.ok(turnCommand("codex", { ...base, first: true, codexSandbox: "danger-full-access" }).args.includes("--dangerously-bypass-approvals-and-sandbox"));
assert.ok(x1.args.some((a) => a.startsWith("mcp_servers.duoreview.env=") && a.includes("DUOREVIEW_PROJECT")));
const x2 = turnCommand("codex", { ...base, session: "T", first: false });
assert.deepEqual([x2.args[0], x2.args[1], ...x2.args.slice(-2)], ["exec", "resume", "T", "-"]);
const g2 = turnCommand("gemini", { ...base, session: "G", first: false });
assert.ok(!g2.stdin && g2.args.at(-1) === "-p" && g2.args.includes("--conversation"));

// ---- çıktı ayrıştırma ----
assert.deepEqual(parseOutput('{"type":"result","session_id":"abc","total_cost_usd":0.5,"usage":{"input_tokens":10,"output_tokens":2}}'),
  { session: "abc", usage: { total_cost_usd: 0.5, input_tokens: 10, output_tokens: 2 } });
const codexOut = ['{"type":"thread.started","thread_id":"t1"}', '{"type":"turn.completed","usage":{"input_tokens":5,"cached_input_tokens":1,"output_tokens":3}}',
  '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":3}}'].join("\n");
assert.deepEqual(parseOutput(codexOut), { session: "t1", usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 3 } }, "Codex oturum toplamını bildirir: son değer geçerli");
assert.deepEqual(parseOutput('{"usage":{"input_tokens":10,"iterations":[{"input_tokens":4},{"input_tokens":6}]}}').usage, { input_tokens: 10 });
assert.deepEqual(addUsage("codex", { input_tokens: 200 }, { input_tokens: 999 }), { input_tokens: 999 });
assert.deepEqual(addUsage("claude", { input_tokens: 5, total_cost_usd: 1 }, { input_tokens: 7, total_cost_usd: 1.5 }), { input_tokens: 12, total_cost_usd: 1.5 });
assert.deepEqual(tokens({ codex: { usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 5 } }, claude: { usage: { input_tokens: 3, cache_read_input_tokens: 50, cache_creation_input_tokens: 7, output_tokens: 2 } } }),
  { fresh: 30, cached: 130, output: 7, cost: 0 });

// ---- tutarlılık: yalnız her koşunun bitirdiği örnekler karşılaştırılır ----
const cons = consistency([
  { name: "team.r1", ran: ["a", "b", "c"], resolved: ["a", "b"] }, { name: "team.r2", ran: ["a", "b", "c"], resolved: ["a"] },
  { name: "claude", ran: ["a", "b"], resolved: ["b"] },
]);
assert.deepEqual(cons.ids, ["a", "b"]);
assert.deepEqual(cons.groups.map((g) => [g.name, g.repeats, g.rate, g.always, g.flaky]), [["team", 2, 0.75, 1, 1], ["claude", 1, 0.5, 1, 0]]);

// ---- eşleştirilmiş fark: az örnekte bütün örnekler kazanılsa da kesin denmez ----
const pair = (n, wins, losses = 0) => {
  const ids = Array.from({ length: n }, (_, i) => `i${String(i).padStart(2, "0")}`);
  const g = (f) => ({ repeats: 1, solved: Object.fromEntries(ids.map((id, i) => [id, Number(f(i))])) });
  return compare(g((i) => i < wins), g((i) => i >= wins && i < wins + losses), ids);
};
assert.deepEqual([pair(5, 5).p, pair(5, 5).clear], [0.0625, false]);
assert.equal(pair(12, 10, 2).p.toFixed(4), "0.0386"); assert.equal(pair(12, 10, 2).clear, true);
assert.deepEqual([pair(10, 0).p, pair(10, 0).diff, pair(10, 0).clear], [1, 0, false]);
assert.deepEqual(pair(12, 6, 2), pair(12, 6, 2), "aynı veri aynı aralığı verir");

// ---- tek ajan: ikinci tur aynı oturumda kendi işini inceler; CLI hatası sonuç sayılmaz ----
const seen = [];
const solo = await runSolo({ agent: "codex", prompt: "p", review: "r", timeoutMs: 1000,
  turn: async (_a, text, o) => { seen.push([text, o.session, o.first]); return { code: 0, session: "T", usage: { input_tokens: 5 * seen.length } }; } });
assert.deepEqual(seen, [["p", null, true], ["r", "T", false]]);
assert.deepEqual([solo.reason, solo.cliFailed, solo.agents.codex.turns, solo.agents.codex.usage.input_tokens], ["done", false, 2, 10]);
const quota = await runSolo({ agent: "codex", prompt: "p", review: "r", timeoutMs: 1000, turn: async () => ({ code: 1, usage: {}, tail: "usage limit" }) });
assert.deepEqual([quota.reason, quota.cliFailed, quota.agents.codex.turns], ["exit 1", true, 1]);
// Gerçek süreç: arka planda kalan alt süreç turu bekletmez, istemi okumadan kapanan CLI koşuyu düşürmez
// (node "exec" adlı betiği çalışma klasöründe bulur)
writeFileSync(join(tmp, "exec.js"), `const { spawn } = require("child_process");
spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
console.log(JSON.stringify({ thread_id: "X", usage: { input_tokens: 1 } })); process.exit(3);`);
process.env.DUOREVIEW_CODEX_BIN = process.execPath;
const t0 = Date.now();
const real = await runTurn("codex", "x".repeat(2_000_000), { ...base, mcp: false, first: true, timeoutMs: 60_000 });
assert.deepEqual([real.code, real.session], [3, "X"], real.tail); assert.ok(Date.now() - t0 < 10_000);
process.env.DUOREVIEW_CODEX_BIN = join(tmp, "codex");
assert.deepEqual(parseOutput("not json"), { session: null, usage: {} });

// ---- takım döngüsü ----
const project = join(tmp, "proj");
execFileSync("git", ["init", "-q", project]);
for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["core.autocrlf", "false"]]) execFileSync("git", ["config", k, v], { cwd: project });
writeFileSync(join(project, "README"), "x\n");
execFileSync("git", ["add", "-A"], { cwd: project }); execFileSync("git", ["commit", "-qm", "base"], { cwd: project });

/** Kurallara uyan sahte ajan: her tur yeni bir MCP oturumudur (gerçek -p turları gibi). */
async function obedient(agent, _text, o) {
  const c = new Client({ name: agent, version: "1" });
  await c.connect(new StdioClientTransport({ command: "node", args: [resolve("dist/server.js")],
    env: { ...process.env, AGENT_ID: agent, DUOREVIEW_DIR: o.dataDir, DUOREVIEW_PROJECT: o.projectDir, DUOREVIEW_LANG: "en" } }));
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${agent} ${name}: ${r.content[0].text}`);
    try { return JSON.parse(r.content[0].text); } catch { return {}; }
  };
  let a = await call("next_action");
  for (let i = 0; i < 20 && !["WAIT", "ALL_DONE"].includes(a.action); i++) {
    let r;
    if (a.action === "PLAN") {
      r = await call("post_tasks", { tasks: [
        { key: "x", title: "X", touches: ["x.txt"], acceptance: ["x.txt exists"], assignee: "claude" },
        { title: "Y", touches: ["y.txt"], assignee: "codex", depends_on: ["x"] },
      ] });
    } else if (a.action === "FINISH_WORK" || a.action === "REWORK") {
      writeFileSync(join(o.projectDir, a.title.toLowerCase() + ".txt"), "done\n");
      r = await call("submit_task", { id: a.id, summary: "done", files: [a.title.toLowerCase() + ".txt"] });
    } else if (a.action === "REVIEW") {
      assert.match(a.diff, /\+done/);
      r = await call("review_task", { id: a.id, verdict: "approve", comment: "ok",
        checks: a.acceptance?.map(() => ({ ok: true, evidence: "x.txt:1" })), alternative: a.id === 1 ? "one write" : undefined });
    } else if (a.action === "TRIAGE") {
      for (const it of a.items) r = await call("triage", { review: it.review, decision: "reject", reason: "same cost" });
    } else throw new Error(`${agent}: unexpected ${a.action}`);
    a = r.next ?? await call("next_action");
  }
  await c.close();
  return { code: 0, ms: 1, session: `s-${agent}`, usage: { input_tokens: 10 } };
}

const res = await runTeam({ projectDir: project, dataDir: join(tmp, "board"), team: ["claude", "codex"], brief: "x", timeoutMs: 120_000, turn: obedient });
assert.equal(res.reason, "done");
assert.deepEqual([res.agents.claude.turns, res.agents.codex.turns], [2, 1]);
assert.equal(res.agents.claude.usage.input_tokens, 20);
assert.deepEqual([res.board.tasks, res.board.done, res.board.alternatives, res.board.rejected], [2, 2, 1, 1]);
assert.ok(res.board.counters["calls:claude"] > 0);

// Hiçbir şey yapmayan ajan: aynı adımda üç tur sonra takılmış sayılır, koşu sonsuza dek sürmez
const lazy = await runTeam({ projectDir: project, dataDir: join(tmp, "board2"), team: ["claude", "codex"], brief: "x", timeoutMs: 60_000,
  turn: async () => ({ code: 0, ms: 1, session: null, usage: {} }) });
assert.equal(lazy.reason, "stuck");
assert.equal(lazy.agents.claude.turns, 3);
assert.equal(lazy.cliFailed, false);

// Açılamayan CLI: hata fırlatsa da koşu biter, ilk turun kuralları her denemede yeniden gider, sonuç CLI hatası sayılır
const opened = [];
const broken = await runTeam({ projectDir: project, dataDir: join(tmp, "board3"), team: ["claude", "codex"], brief: "x", timeoutMs: 60_000,
  turn: (_a, text, o) => { opened.push([text.includes("next_action now"), o.first, o.session]); throw new Error("CLI not found"); } });
assert.deepEqual([broken.reason, broken.cliFailed, broken.agents.claude.turns], ["stuck", true, 3]);
assert.ok(opened.every(([rules, first]) => rules && first)); assert.equal(new Set(opened.map((x) => x[2])).size, 3);
assert.match(broken.agents.claude.tail, /CLI not found/);

rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
console.log("BENCH OK");
