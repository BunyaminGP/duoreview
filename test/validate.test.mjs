// Arayüzden gelen değerlerin doğrulanması (allow-list ve sınırlar).
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const V = createRequire(import.meta.url)("../app/validate.js");

assert.ok(V.isAgent("claude") && V.isAgent("codex") && V.isAgent("gemini"));
for (const bad of ["", "Claude", "../x", null, undefined, 1, {}]) assert.equal(V.isAgent(bad), false, String(bad));

assert.equal(V.dim(80, 100), 80);
for (const bad of [0, 1, -5, 501, 1.5, NaN, "80", null, undefined]) assert.equal(V.dim(bad, 100), 100, String(bad));

const dir = mkdtempSync(join(tmpdir(), "val-"));
writeFileSync(join(dir, "f.txt"), "x");
assert.equal(V.isDir(dir), true);
assert.equal(V.isDir(join(dir, "f.txt")), false, "dosya klasör değildir");
assert.equal(V.isDir(join(dir, "yok")), false);
for (const bad of [null, undefined, 5, {}, "x".repeat(2000)]) assert.equal(V.isDir(bad), false);
rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const ok = V.sanitizeCfg({ team: ["gemini", "codex", "claude"], captain: "codex", reviewMode: "immediate", kickoff: "solo", profile: "guclu", brief: "iş", verify: " npm test ", models: { claude: "opus", codex: " gpt-5-codex ", gemini: "gemini-3.8-flash-high" }, efforts: { claude: "high", codex: "low", gemini: "max" } });
assert.deepEqual(ok, { subagents: "research", team: ["claude", "codex", "gemini"], captain: "codex", reviewMode: "immediate", kickoff: "solo", profile: "guclu", brief: "iş", verify: "npm test", models: { claude: "opus", codex: "gpt-5-codex", gemini: "gemini-3.8-flash-high" }, efforts: { claude: "high", codex: "low", gemini: "max" } });
// Kaptan takımdan biri olmalı; tek kişilik ya da bozuk takım eski ikiliye düşer
assert.deepEqual(V.sanitizeCfg({ team: ["codex", "gemini"], captain: "claude" }).captain, "codex");
for (const bad of [["gemini"], ["gemini", "root"], "claude,codex", null]) assert.deepEqual(V.sanitizeCfg({ team: bad }).team, ["claude", "codex"]);

const evil = V.sanitizeCfg({ captain: "root", reviewMode: "x", profile: "?", brief: "a".repeat(9000), models: { claude: "x; rm -rf /", codex: "$(calc)" }, efforts: { claude: "turbo", codex: 5 } });
assert.equal(evil.captain, "claude"); assert.equal(evil.reviewMode, "after_all"); assert.equal(evil.profile, "dengeli"); assert.equal(evil.kickoff, "joint");
assert.equal(evil.brief.length, 9000);
const longBrief = "İş 🧪\r\nçok satır\t".repeat(3000);
assert.equal(V.sanitizeCfg({ brief: longBrief }).brief, longBrief);
assert.equal(evil.verify, "");
assert.equal(V.sanitizeCfg({ verify: "x".repeat(5000) }).verify.length, 1000);
assert.deepEqual(evil.models, { claude: "", codex: "", gemini: "" }, "model adında kabuk karakterleri olamaz");
assert.deepEqual(evil.efforts, { claude: "", codex: "", gemini: "" });
for (const junk of [null, undefined, 3, "x", []]) assert.equal(V.sanitizeCfg(junk).captain, "claude");
assert.ok(V.DECISIONS.includes("accept") && !V.DECISIONS.includes("delete"));
for (const mode of ["off", "research", "scoped"]) assert.equal(V.sanitizeCfg({ subagents: mode }).subagents, mode);
assert.equal(V.sanitizeCfg({ subagents: "unlimited" }).subagents, "research");
const ui = V.sanitizeUi({ cols: { claude: -4, codex: Infinity, gemini: 10000 }, side: 900,
  font: { claude: 2, codex: 99, gemini: "14" }, composer: { claude: -2, codex: 99999, gemini: NaN }, max: "root", advanced: "true" });
assert.equal(ui.side, 600);
assert.deepEqual(ui.font, { claude: 9, codex: 24, gemini: 13 });
assert.deepEqual(ui.composer, { claude: 40, codex: 2000, gemini: 52 });
assert.ok(Object.values(ui.cols).every((n) => Number.isFinite(n) && n > 0 && n <= 1));
assert.ok(Math.abs(Object.values(ui.cols).reduce((a, b) => a + b, 0) - 1) < 1e-12);
assert.equal(ui.max, null); assert.equal(ui.advanced, false);
assert.equal(V.sanitizeUi({ side: -1 }).side, 260);
assert.equal(V.sanitizeUi({ max: "codex", advanced: true }).max, "codex");
assert.equal(V.sanitizeUi(null).side, 340);
console.log("VALIDATE OK");
