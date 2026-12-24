// Bir görevin değişikliği: üstlenme ile gönderim arasındaki farktan başka görevlerin işi ayıklanır.
import type { DatabaseSync } from "node:sqlite";
import { relative } from "node:path";
import { changedFiles, diffOf, projectDir } from "./git.js";
import { all, norm, overlaps, parsePaths, type Task } from "./flow.js";

const display = (abs: string) => relative(projectDir(), abs).replace(/\\/g, "/");
const isTest = (p: string) => /(^|\/)(tests?|specs?|__tests__)\/|(^|\/)test_[^/]*$|[._-](test|spec)s?\.[^/]+$/i.test(p);
const ACTIVE = ["WORKING", "REWORK", "REVIEW"];
const pathsOf = (t: Task) => [...parsePaths(t.touches), ...parsePaths(t.files)];

/**
 * Görevin kendi değişiklikleri. Görevin touches/files listesindeki dosya her zaman onundur. Kalanlardan, bitmemiş başka bir
 * görevin dosyaları ve başka bir görevin gönderiminden beri değişmemiş dosyaları (ör. ortak bu arada bitirdi) çıkarılır.
 * diff null: git deposu yok ya da git çalışmadı.
 */
export function taskChanges(db: DatabaseSync, t: Task, head: string | null, files: string[]) {
  const changed = t.base && head ? changedFiles(t.base, head) : null;
  if (!changed) return { diff: null, unclaimed: [], tests: [], delta: [] };
  const declared = [...parsePaths(t.touches), ...files.map(norm)];
  const rest = all<Task>(db, "SELECT * FROM tasks WHERE owner IS NOT NULL AND id<>?", t.id).map((o) => ({ o, paths: pathsOf(o) }));
  const later = new Map<number, Set<string>>();
  /** Biten görevin gönderiminden sonra yeniden değişen dosya artık onun işi değildir. */
  const changedLater = (o: Task, f: string) => {
    if (ACTIVE.includes(o.status) || !o.head) return false;
    if (!later.has(o.id)) later.set(o.id, new Set((changedFiles(o.head, head!) ?? []).map((c) => norm(c.path))));
    return later.get(o.id)!.has(f);
  };
  const own = changed.filter(({ path }) => {
    const f = norm(path);
    return overlaps([f], declared) || !rest.some(({ o, paths }) => overlaps([f], paths) && !changedLater(o, f));
  });
  const paths = own.map((c) => c.path);
  const since = t.head ? new Set((changedFiles(t.head, head!) ?? []).map((c) => c.path)) : new Set<string>();
  return {
    diff: diffOf(t.base!, head!, paths),
    unclaimed: paths.filter((p) => !overlaps([norm(p)], declared)).map(display),
    tests: own.filter((c) => c.status !== "A").map((c) => display(c.path)).filter(isTest),
    delta: paths.filter((p) => since.has(p)).map(display),
  };
}

/** Gönderimden sonra değişen, bu göreve ait dosyalar (başka bir bitmemiş görevin dosyaları sayılmaz). */
export function changedSinceSubmit(db: DatabaseSync, t: Task, now: string | null): string[] {
  if (!t.head || !now || now === t.head) return [];
  const mine = [...pathsOf(t), ...parsePaths(t.unclaimed)];
  const active = all<Task>(db, "SELECT * FROM tasks WHERE owner IS NOT NULL AND id<>?", t.id).filter((o) => ACTIVE.includes(o.status)).flatMap(pathsOf);
  return (changedFiles(t.head, now) ?? []).map((c) => c.path)
    .filter((p) => overlaps([norm(p)], mine) && !overlaps([norm(p)], active)).map(display);
}
