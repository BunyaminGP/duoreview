// Kullanım okuyucuları: sahte Codex kaydı ve sahte Claude durum dosyası ile.
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const { readCodexUsage, readClaudeUsage, readAgyUsage, windowOf } = createRequire(import.meta.url)("../app/usage.js");

const home = mkdtempSync(join(tmpdir(), "usage-"));
const day = join(home, ".codex", "sessions", "2026", "10", "03");
mkdirSync(day, { recursive: true });
const now = Date.parse("2026-10-03T10:00:00Z");
const ev = (ts, used5, reset5) => JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count",
  info: { total_token_usage: { total_tokens: 1234 } },
  rate_limits: { plan_type: "plus", primary: { used_percent: used5, window_minutes: 300, resets_at: reset5 / 1000 },
                 secondary: { used_percent: 8, window_minutes: 10080, resets_at: (now + 3 * 86400e3) / 1000 } } } });
writeFileSync(join(day, "rollout-2026-10-03T08-00-00-aaa.jsonl"),
  [ev("2026-10-03T08:10:00Z", 40, now + 3600e3), "{yarım satır", ev("2026-10-03T09:30:00Z", 62, now + 1800e3), "bozuk"].join("\n"));

let u = readCodexUsage(now, home);
assert.equal(u.ok, true);
assert.equal(u.five.pct, 62, "en son olay kullanılmalı");
assert.equal(u.five.resetsAt, now + 1800e3);
assert.equal(u.week.pct, 8);
assert.equal(u.plan, "plus");

// Sıfırlanma zamanı geçmişse pencere yenilenmiştir
u = readCodexUsage(now + 2 * 3600e3, home);
assert.equal(u.five.pct, 0); assert.equal(u.five.renewed, true); assert.equal(u.five.resetsAt, null);

assert.equal(readCodexUsage(now, join(home, "yok")).ok, false);

// Claude durum dosyası: epoch saniye ve ISO biçimi
const f = join(home, "claude-status.json");
writeFileSync(f, JSON.stringify({ at: now, model: "Haiku 4.5", ctx: 7, rate_limits: {
  five_hour: { used_percentage: 12, resets_at: (now + 600e3) / 1000 },
  seven_day: { used_percentage: 17, resets_at: new Date(now + 86400e3).toISOString() } } }));
const c = readClaudeUsage(f, now);
assert.equal(c.five.pct, 12); assert.equal(c.five.resetsAt, now + 600e3);
assert.equal(c.week.resetsAt, now + 86400e3);
assert.equal(c.model, "Haiku 4.5");
assert.equal(readClaudeUsage(join(home, "yok.json"), now).ok, false);
writeFileSync(f, JSON.stringify({ at: now, rate_limits: null }));
assert.equal(readClaudeUsage(f, now).ok, false, "limit bilgisi yoksa göstergede gizlenir");
assert.equal(windowOf(null, 1, 300, now), null);

// agy usage --json: kalan oran → kullanılan yüzde; seçili modelin grubu
const bucket = (window, remaining_fraction, reset_time) => ({ window, remaining_fraction, reset_time });
const agy = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
  { name: "Gemini Models", description: "Models within this group: Gemini Neon, Gemini Carbon", buckets: [
    bucket("weekly", 0.931, new Date(now + 86400e3).toISOString()), bucket("5h", 0.04, new Date(now + 600e3).toISOString())] },
  { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [bucket("weekly", 0.5), bucket("5h", 1)] },
] } } });
const g = readAgyUsage(agy, "gemini-4-neon-high", now, now);
assert.deepEqual([g.ok, g.five.pct, g.five.resetsAt, g.week.pct], [true, 96, now + 600e3, 7]);
assert.equal(readAgyUsage(agy, "claude-opus-5-5-low", now, now).week.pct, 50);
assert.equal(readAgyUsage(agy, "", now, now).week.pct, 7);
assert.equal(readAgyUsage(agy, "gemini-4-neon-high", now, now + 700e3).five.pct, 0, "pencere yenilendi");
for (const bad of ["", "{}", "Sign in required", '{"command":{"data":{"groups":[]}}}']) assert.equal(readAgyUsage(bad, "", now, now).ok, false);

console.log("USAGE OK");
rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
