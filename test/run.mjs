// Tüm testleri en çok 4 süreçte birden çalıştırır; her dosya kendi geçici klasörünü ve panosunu kullanır.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const dir = import.meta.dirname;
const files = readdirSync(dir).filter((f) => f.endsWith(".test.mjs"));
// Uzun sürenler önce başlar: sona kalan tek uzun dosya toplam süreyi uzatır
const slow = ["evidence.test.mjs", "review.test.mjs", "joint.test.mjs", "bench.test.mjs"];
const queue = [...slow, "e2e.mjs", ...files.filter((f) => !slow.includes(f)), "electron-node.mjs"];
const failed = [];

const runFile = (f) => new Promise((resolve) => {
  const started = Date.now();
  let out = "";
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(dir, f)], { cwd: join(dir, "..") });
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { out += d; });
  p.on("close", (code) => {
    console.log(`${code === 0 ? "ok  " : "FAIL"} ${f} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    if (code !== 0) {
      failed.push(f); console.log(out);
      // GitHub'da hata, günlüğü açmadan da görünsün
      if (process.env.GITHUB_ACTIONS) console.log(`::error title=${f}::${out.slice(-3000).replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
    }
    resolve();
  });
});
const worker = async () => { for (let f; (f = queue.shift());) await runFile(f); };
await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
console.log(failed.length ? `FAILED: ${failed.join(", ")}` : `ALL OK (${files.length + 2} files)`);
process.exitCode = failed.length ? 1 : 0;
