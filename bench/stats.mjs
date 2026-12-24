// Koşu istatistikleri: kullanım toplama ve tekrarlı koşuların karşılaştırması. Yan etkisi yoktur; test/bench.test.mjs sınar.

/** Koşu adından tekrar grubu: "team.r2" → "team". */
export const groupOf = (name) => name.replace(/\.r\d+$/, "");

/**
 * Bir turun kullanımını toplama ekler. CLI'lar farklı sayar: Codex sürdürülen oturumda oturum toplamını,
 * Claude token'ı tur başına ama total_cost_usd'yi oturum toplamı olarak bildirir. Toplam bildirilen değer eklenmez, yerine geçer.
 */
export function addUsage(agent, total, turn) {
  for (const [k, v] of Object.entries(turn)) {
    total[k] = agent === "codex" || k === "total_cost_usd" ? v : (total[k] ?? 0) + v;
  }
  return total;
}

/** Ortak tanım: önbellekten gelmeyen girdi, önbellekten okunan, çıktı. Codex'in input_tokens'ı önbelleği içerir, Claude'unki içermez. */
export function tokens(agents = {}) {
  const out = { fresh: 0, cached: 0, output: 0, cost: 0 };
  for (const { usage: u = {} } of Object.values(agents)) {
    const inside = u.cached_input_tokens ?? 0;
    out.fresh += (u.input_tokens ?? 0) - inside + (u.cache_creation_input_tokens ?? 0);
    out.cached += inside + (u.cache_read_input_tokens ?? 0);
    out.output += u.output_tokens ?? 0;
    out.cost += u.total_cost_usd ?? 0;
  }
  return out;
}

/** Tohumlu üreteç: aynı veriden her zaman aynı aralık çıkar. */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};

/**
 * İki grubun aynı örneklerdeki farkı (a - b). ci: örnekler üzerinden bootstrap %95 aralığı; p: iki yönlü işaret testi
 * (tek tekrarda McNemar'ın kesin biçimi). Az örnekte aralık yanıltıcı biçimde daralır: fark ancak ikisi birlikte gösteriyorsa clear olur.
 */
export function compare(a, b, ids, samples = 5000) {
  const diff = ids.map((id) => a.solved[id] / a.repeats - b.solved[id] / b.repeats);
  const mean = (xs) => xs.reduce((n, x) => n + x, 0) / Math.max(xs.length, 1);
  const better = diff.filter((d) => d > 0).length, worse = diff.filter((d) => d < 0).length;
  const next = random(1), means = [];
  for (let i = 0; i < samples; i++) means.push(mean(diff.map(() => diff[Math.floor(next() * diff.length)])));
  means.sort((x, y) => x - y);
  const n = better + worse;
  let tail = 0, choose = 1;
  for (let k = 0; k <= Math.min(better, worse); k++) { tail += choose; choose = (choose * (n - k)) / (k + 1); }
  const p = Math.min(1, (2 * tail) / 2 ** n);
  const ci = [means[Math.floor(samples * 0.025)], means[Math.ceil(samples * 0.975) - 1]];
  return { diff: mean(diff), better, worse, ci, p, clear: p < 0.05 && (ci[0] > 0 || ci[1] < 0) };
}

/**
 * Tutarlılık. runs: [{ name, ran: [örnek id], resolved: [örnek id] }] (yalnız değerlendirilmiş koşular).
 * Gruplar yalnız hepsinin her tekrarda koştuğu örneklerde karşılaştırılır; flaky: bazı tekrarlarda çözülüp bazılarında çözülmeyen.
 */
export function consistency(runs) {
  const groups = Map.groupBy(runs, (r) => groupOf(r.name));
  const common = runs.length ? runs.map((r) => new Set(r.ran)).reduce((a, b) => new Set([...a].filter((x) => b.has(x)))) : new Set();
  const ids = [...common].sort();
  return { ids, groups: [...groups].map(([name, rs]) => {
    const solved = ids.map((id) => rs.filter((r) => r.resolved.includes(id)).length);
    const n = Math.max(ids.length, 1);
    return {
      name, repeats: rs.length, solved: Object.fromEntries(ids.map((id, i) => [id, solved[i]])),
      rate: solved.reduce((a, b) => a + b, 0) / (n * rs.length),
      always: solved.filter((k) => k === rs.length).length,
      flaky: solved.filter((k) => k > 0 && k < rs.length).length,
    };
  }) };
}
