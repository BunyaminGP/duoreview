// Bir görevin değişikliği: üstlenme ile gönderim arasındaki farktan başka görevlerin işi ayıklanır.
import type { DatabaseSync } from "node:sqlite";
import { relative } from "node:path";
import { changedFiles, diffOf, projectDir } from "./git.js";
import { all, covers, declaredPaths, norm, type Task } from "./flow.js";

const display = (abs: string) => relative(projectDir(), abs).replace(/\\/g, "/");
const isTest = (p: string) => /(^|\/)(tests?|specs?|__tests__)\/|(^|\/)test_[^/]*$|[._-](test|spec)s?\.[^/]+$/i.test(p);
const ACTIVE = ["WORKING", "REWORK", "REVIEW"];

/** Dosya başka bir görevin işi mi: bitmemiş bir görevin dosyası ya da biten görevin gönderiminden beri değişmemiş dosyası. */
function others(db: DatabaseSync, t: Task, head: string) {
  const rest = all<Task>(db, "SELECT * FROM tasks WHERE owner IS NOT NULL AND id<>?", t.id).map((o) => ({ o, paths: declaredPaths(o) }));
  const later = new Map<number, Set<string>>();
  /** Biten görevin gönderiminden sonra yeniden değişen dosya artık onun işi değildir. */
  const changedLater = (o: Task, path: string) => {
    if (ACTIVE.includes(o.status) || !o.head) return false;
    if (!later.has(o.id)) later.set(o.id, new Set((changedFiles(o.head, head) ?? []).map((c) => c.path)));
    return later.get(o.id)!.has(path);
  };
  return {
    working: rest.some(({ o }) => o.status === "WORKING" || o.status === "REWORK"),
    active: (path: string) => rest.some(({ o, paths }) => ACTIVE.includes(o.status) && covers(path, paths)),
    owns: (path: string) => rest.some(({ o, paths }) => covers(path, paths) && !changedLater(o, path)),
  };
}

/**
 * Görevin kendi değişiklikleri. Görevin touches/files listesindeki dosya her zaman onundur; kalanlardan başka görevlerin
 * işi çıkarılır. diff null: git deposu yok ya da git çalışmadı.
 */
export function taskChanges(db: DatabaseSync, t: Task, head: string | null, files: string[]) {
  const changed = t.base && head ? changedFiles(t.base, head) : null;
  if (!changed) return { diff: null, unclaimed: [], tests: [], delta: [] };
  const declared = declaredPaths({ ...t, files: JSON.stringify(files) });
  const other = others(db, t, head!);
  const own = changed.filter(({ path }) => covers(path, declared) || !other.owns(path));
  const paths = own.map((c) => c.path);
  const since = t.head ? new Set((changedFiles(t.head, head!) ?? []).map((c) => c.path)) : new Set<string>();
  return {
    diff: diffOf(t.base!, head!, paths),
    unclaimed: paths.filter((p) => !covers(p, declared)).map(display),
    tests: own.filter((c) => c.status !== "A").map((c) => display(c.path)).filter(isTest),
    delta: paths.filter((p) => since.has(p)).map(display),
  };
}

/**
 * Gönderimden sonra değişen, bu görevin sayılabilecek dosyalar; denetlenemediyse null. İncelenen diff'teki dosyalara her zaman
 * bakılır. Diff'te olmayan sahipsiz dosya da sayılır, ama başka bir görev sürerken kimin değiştirdiği bilinemez: o zaman sayılmaz.
 */
export function changedSinceSubmit(db: DatabaseSync, t: Task, now: string | null): string[] | null {
  if (!t.head || now === t.head) return [];
  const changed = now ? changedFiles(t.head, now) : null;
  if (!changed) return null;
  const declared = declaredPaths(t);
  const reviewed = new Set((JSON.parse(t.unclaimed ?? "[]") as string[]).map(norm)); // dosya adı, kalıp değil
  const mine = (p: string) => covers(p, declared) || reviewed.has(norm(p));
  const other = others(db, t, now!);
  return changed.map((c) => c.path).filter((p) => mine(p) ? !other.active(p) : !other.working && !other.owns(p)).map(display);
}
