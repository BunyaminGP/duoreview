// Görev başına diff: tüm ajanlar aynı klasörde çalıştığı için `git diff` herkesin değişikliğini karıştırır.
// Üstlenirken ve gönderirken çalışma ağacının anlık görüntüsü (git ağacı) alınır; ikisinin farkı o görevin işidir.
// Gerçek index'e ve çalışma ağacına dokunulmaz: index geçici bir kopyada güncellenir.
import { execFileSync } from "node:child_process";
import { copyFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const git = (cwd: string, args: string[], env: Record<string, string> = {}, stderr: "ignore" | "pipe" = "ignore") =>
  execFileSync("git", args, {
    cwd, encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", stderr],
    maxBuffer: 256 * 1024 * 1024, windowsHide: true,
  });

// Gerçek yol: git kök klasörü kanonik döndürür; kısa ad (RUNNER~1) ya da sembolik bağ kalırsa göreli yollar bozulur.
export const projectDir = () => {
  const dir = process.env.DUOREVIEW_PROJECT || process.cwd();
  try { return realpathSync.native(dir); } catch { return dir; }
};

/** Depo kökü ve index dosyası; bulununca süreç boyunca hatırlanır (Windows'ta her git süreci ~0,2 sn). Depo yoksa hata verir. */
const repos = new Map<string, { top: string; index: string }>();
function repo(cwd: string) {
  let r = repos.get(cwd);
  if (!r) {
    const [top, index] = git(cwd, ["rev-parse", "--show-toplevel", "--git-path", "index"]).trim().split(/\r?\n/);
    repos.set(cwd, r = { top, index: resolve(cwd, index) });
  }
  return r;
}

/**
 * Çalışma ağacının (.gitignore dışı, izlenmeyen dosyalar dahil) ağaç kimliği; git deposu değilse ya da git çalışmadıysa null.
 * skipped: eklenemeyen dosyaların git hataları buraya yazılır.
 */
export function snapshot(cwd = projectDir(), skipped: string[] = []): string | null {
  let r: { top: string; index: string };
  try { r = repo(cwd); } catch { return null; }
  const { top } = r;
  const index = join(tmpdir(), `duoreview-${process.pid}-${Date.now()}.idx`);
  const env = { GIT_INDEX_FILE: index };
  try {
    // Gerçek index'in kopyası dosya durum önbelleğini taşır: büyük depoda her dosya yeniden okunmaz.
    try { copyFileSync(r.index, index); } catch {}
    // Eklenemeyen tek dosya (Windows'ta "nul", commit'siz iç depo) sıfırdan farklı çıkış verir ama kalanı eklenir.
    try { git(top, ["add", "-A", "--ignore-errors"], { ...env, LC_ALL: "C" }, "pipe"); }
    catch (e) {
      const errors = String((e as { stderr?: string }).stderr ?? "").split(/\r?\n/).filter((l) => /^(error|fatal): /.test(l));
      // Tek tek dosyalar dışında bir neden varsa (disk, bozuk index) görüntü eksik değil geçersizdir
      if (!errors.length || errors.some((l) => l.startsWith("fatal: ") && !l.includes("adding files failed"))) return null;
      skipped.push(...errors.map((l) => l.replace(/^\w+: /, "")));
    }
    return git(top, ["write-tree"], env).trim();
  } catch { return null; }
  finally { rmSync(index, { force: true }); }
}

/** İki anlık görüntü arasında değişen dosyalar (mutlak yol; yeniden adlandırma = silinen + eklenen). Git çalışmazsa null. */
export function changedFiles(base: string, head: string, cwd = projectDir()): { path: string; status: string }[] | null {
  try {
    const { top } = repo(cwd);
    // -z: ASCII dışı adlar tırnaklanıp kaçış dizisine çevrilmez
    const parts = git(top, ["diff", "--name-status", "-z", "--no-renames", base, head]).split("\0");
    const out: { path: string; status: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i], path: resolve(top, parts[i + 1]) });
    return out;
  } catch { return null; }
}

const ARGS_LIMIT = 20_000; // Windows komut satırı sınırı (32 767 karakter) aşılmasın
/** paths: mutlak yollar. Git çalışmazsa null (boş metin "değişiklik yok" demektir). */
export function diffOf(base: string, head: string, paths: string[], cwd = projectDir()): string | null {
  if (!paths.length) return "";
  try {
    const { top } = repo(cwd);
    const chunks: string[][] = [[]];
    let size = 0;
    for (const p of paths.map((p) => relative(top, p).replace(/\\/g, "/"))) {
      if (size + p.length > ARGS_LIMIT) { chunks.push([]); size = 0; }
      chunks.at(-1)!.push(p);
      size += p.length + 3;
    }
    return chunks.map((c) => git(top, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", base, head, "--", ...c]))
      .join("").trimEnd();
  } catch { return null; }
}
