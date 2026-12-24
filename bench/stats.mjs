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
