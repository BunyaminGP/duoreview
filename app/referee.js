// Hakem: ajanlar boşa çıkınca (ve ekranda onay sorusu yokken) terminallerine yazı gönderir.
//  1) ilk protokol mesajı  2) ortağın send_prompt'u  3) "sıra sende" dürtmesi
// Electron'a bağımlı değildir; write/getDb dışarıdan verilir (testlerde sahte verilir).
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { t } = require("./i18n");

const AGENTS = ["claude", "codex", "gemini"];
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;
// Ekranın sonunda bir onay/güven sorusu varsa Enter'a basmak onu kullanıcı adına onaylamak olur.
// Çıplak "approve" aranmaz: ajanın kendi review_task(verdict: "approve") çağrısı ekranda görünür ve ajan boşta sanılmazdı.
// Codex açılış menüleri de (güncelleme, klasöre güven) böyledir. İmleç hareketleri silindiği için boşluklar kaybolabilir: \s* kullan.
// MENU tek başına onay ekranıdır. ASK düz yazıda da geçer ("Do you want to keep the old API?"): yalnız ekranda CHOICE da varsa sayılır,
// yoksa ajanın son cümlesi onay sorusu sanılır ve ajan sonsuza dek dürtülmezdi. Kararsız durumda onay sorusu sayılır:
// yanlış alarmın bedeli bekleyen bir ajan, kaçırmanınki kullanıcı adına verilmiş bir onaydır.
const MENU = new RegExp([
  "\\(y\\/n\\)|\\[y\\/n\\]|press\\s*enter\\s*to\\s*(confirm|continue)|enter\\s*to\\s*(confirm|select)|esc\\s*to\\s*cancel",
  "trust\\s*this\\s*folder|trust\\s*the\\s*files|do\\s*you\\s*trust|trust\\s*and\\s*continue|enter\\s*continue",
  "allow\\s*once|approval\\s*(required|needed)",
  "[›❯]\\s*\\d+\\.\\s*\\S", // seçim imleci numaralı bir seçenekte duruyor
].join("|"), "i");
const ASK = new RegExp([
  "do\\s*you\\s*want\\s*to|would\\s*you\\s*like\\s*to|allow\\s*(this|codex|claude)|approve\\?|update\\s*now",
  "allow\\s*calling|run\\s*this\\s*command\\?|accept\\s*this\\s*file\\s*edit\\?|requested\\s*permission", // agy
].join("|"), "i");
// Seçenekler alt alta ya da imleç hareketi silindiği için bitişik ("YesNo") olabilir.
const CHOICE = /1\.\s*\S[\s\S]*2\.\s*\S|1\.\s*[Yy]es|([Yy]es|YES|[Aa]llow|[Aa]pprove|[Aa]ccept)[\s\S]{0,80}([Nn]o|NO|[Dd]eny|[Rr]eject|[Cc]ancel|[Dd]ecline)(?![a-z])/;
// Seçim imleci numarasız bir seçenekte duruyor. Büyük harf aranır: kullanıcının yazdığı mesaj da aynı imleçle yankılanır.
// agy imleç olarak ">" kullanır; bu işaret alıntı ve diff satırında da geçtiği için yalnız "Yes," / "No," ile aranır.
const CURSOR = /[›❯]\s*(Yes|No|Allow|Approve|Accept|Deny|Reject|Trust|Proceed)(?![a-z])|>\s*(Yes|No),/;
const isApproval = (tail) => MENU.test(tail) || CURSOR.test(tail) || (ASK.test(tail) && CHOICE.test(tail));
const FRAGMENT = new RegExp(`${MENU.source}|${ASK.source}`, "i");
// Hakemin yazdığı metin terminalde yankılanır. İçinde onay kalıbı geçerse (ör. ortağın mesajında "do you want to")
// inject kendi yankısını onay sorusu sanar, Enter'a basmaz ve mesaj sonsuza dek yeniden denenir. Eşleşme "_" ile bozulur.
function defuse(text) {
  for (let m; (m = FRAGMENT.exec(text));) text = text.slice(0, m.index + 1) + "_" + text.slice(m.index + 1);
  return text;
}
// agy durumunu kendisi bildirir (OSC 7501: working | blocked | idle | done | error). blocked: onay, giriş ya da soru bekliyor.
const STATE = /\x1b\]7501;state=(working|blocked|idle|done|error):(?:[^\x07\x1b]*:)?app=antigravity(?::[^\x07\x1b]*)?(?:\x07|\x1b\\)/g;
const WORKING_MAX_MS = 600_000; // "çalışıyor" deyip bu kadar süre hiç çıktı vermeyen ajanın durumu bayat sayılır
const COOLDOWN_MS = 90_000;
const MAX_SAME_NUDGES = 3;   // ajan hiç araç çağırmadan bu kadar dürtme alırsa takılmış sayılır
const MAX_TOTAL_NUDGES = 12; // araç çağırsa da aynı adımda bu kadar dürtmeden sonra durulur (boşa giden token)

async function createReferee({ distDir, getDb, write, blocked = () => null, now = Date.now, idleMs = 5000, minStartMs = 4000 }) {
  const flow = await import(pathToFileURL(path.join(distDir, "flow.js")).href);
  const st = Object.fromEntries(AGENTS.map((a) => [a, fresh()]));

  const waiting = (s) => s.state === "blocked" || isApproval(s.tail);
  function noNudge() { return { sig: "", at: 0, count: 0, total: 0, calls: 0, logged: false }; }
  function fresh() {
    return { running: false, sending: false, held: false, prompt: { id: null, at: 0, count: 0 }, startedAt: 0, lastOutput: 0, tail: "", part: "", state: "", initial: null, nudge: noNudge(), status: "off", flow: "", why: "", quotaLogged: false };
  }

  const api = {
    start(agent) { st[agent] = { ...fresh(), running: true, startedAt: now(), lastOutput: now() }; },
    stop(agent) { st[agent] = fresh(); },
    queueInitial(agent, text) { st[agent].initial = text; },
    noteOutput(agent, data) {
      const s = st[agent];
      s.lastOutput = now();
      // Terminal dizisi iki parçaya bölünmüş gelebilir: kapanmamış OSC ya da sondaki tek ESC sonraki parçayla birleşir
      let text = s.part + data;
      const open = text.lastIndexOf("\x1b]");
      s.part = open >= 0 && text.length - open < 4096 && !/\x07|\x1b\\/.test(text.slice(open)) ? text.slice(open) : text.endsWith("\x1b") ? "\x1b" : "";
      if (s.part) text = text.slice(0, text.length - s.part.length);
      const show = (x) => { s.tail = (s.tail + x.replace(ANSI, "")).slice(-700); };
      let at = 0;
      // Durum kodu yalnız agy'den kabul edilir; başka ajanın ekrana yazdığı aynı dizi yok sayılır
      if (agent === "gemini") for (const m of text.matchAll(STATE)) {
        show(text.slice(at, m.index));
        at = m.index + m[0].length;
        if (m[1] === s.state) continue;
        if (s.state === "blocked") s.tail = ""; // soru cevaplandı: ekrandaki metni eskidi
        else if (s.state === "working") s.tail = s.tail.replace(/esc\s*to\s*cancel/gi, ""); // agy bunu çalışırken gösterir; kalan metin denetlenir
        s.state = m[1];
      }
      show(text.slice(at));
    },
    // Kullanıcı onay sorusunu cevapladıysa eski ekran metni geçersizdir. Cevap olmayan tuş (ok, Tab) soruyu ekranda bırakır:
    // metin silinirse hakem boşta sanıp Enter'a basar ve soruyu kullanıcı adına cevaplar.
    noteInput(agent, answered = true) { if (answered) st[agent].tail = ""; st[agent].lastOutput = now(); },
    hold(agent, held = true) { st[agent].held = held; },
    awaitingApproval(agent) { return waiting(st[agent]); },
    statuses() {
      return Object.fromEntries(AGENTS.map((a) => [a, { status: st[a].status, flow: st[a].flow, why: st[a].why }]));
    },
    tick() {
      const db = getDb();
      if (!db) return;
      for (const agent of AGENTS) {
        const s = st[agent];
        if (!s.running) { s.status = "off"; continue; }
        if (s.sending) { s.status = "busy"; continue; }
        const silent = now() - s.lastOutput;
        const quiet = silent >= idleMs && now() - s.startedAt >= minStartMs && !(s.state === "working" && silent < WORKING_MAX_MS);
        s.status = !quiet ? "busy" : waiting(s) ? "approval" : s.held ? "held" : "idle";

        let na = null;
        try { na = flow.nextAction(db, agent); s.flow = na.action; } catch { s.flow = ""; }
        if (s.status !== "idle") continue;

        // Kota doluysa ajana hiçbir şey yazma: yeni tur = boşa giden token. Pencere yenilenince kendiliğinden sürer.
        const why = blocked(agent);
        if (why) {
          s.status = "quota"; s.why = why;
          if (!s.quotaLogged) { s.quotaLogged = true; flow.logEvent(db, "app", t("evQuotaStopped", { agent, why })); }
          continue;
        }
        if (s.quotaLogged) {
          // Kota dolmadan önce tükenen dürtme hakkı yenilenir, yoksa ajan kotası açılsa da uyandırılmaz
          s.quotaLogged = false; s.why = ""; s.nudge = noNudge(); s.prompt = { id: null, at: 0, count: 0 };
          flow.logEvent(db, "app", t("evQuotaRenewed", { agent }));
        }

        const say = (text, why, delivered = () => {}) => {
          s.sending = true;
          s.lastOutput = now();
          s.status = "busy";
          const finish = (ok) => {
            s.sending = false;
            if (ok === false || st[agent] !== s || getDb() !== db) return;
            delivered();
            flow.logEvent(db, "app", `${agent}: ${why}`);
          };
          try {
            const result = write(agent, defuse(text.replace(/\s*\n\s*/g, " ")));
            if (result?.then) result.then(finish, () => finish(false));
            else finish(result);
          } catch { finish(false); }
        };

        if (s.initial) { const txt = s.initial; say(txt, t("evProtocolSent"), () => { if (s.initial === txt) s.initial = null; }); continue; }

        const msg = db.prepare("SELECT id, sender, text FROM messages WHERE recipient=? AND kind='prompt' AND read=0 ORDER BY id LIMIT 1").get(agent);
        if (msg) {
          if (s.prompt.id !== msg.id) s.prompt = { id: msg.id, at: 0, count: 0 };
          const p = s.prompt;
          if (p.count < MAX_SAME_NUDGES && (!p.count || now() - p.at >= COOLDOWN_MS)) {
            p.at = now();
            say(t("promptFrom", { sender: msg.sender, text: "read_inbox" }), "read_inbox", () => { p.count++; });
            continue;
          }
        } else {
          s.prompt = { id: null, at: 0, count: 0 };
        }

        if (!na || na.action === "WAIT" || na.action === "ALL_DONE") { s.nudge = noNudge(); continue; }
        const sig = flow.signature(na);
        const what = na.task ? `${na.action} #${na.task.id}` : na.action;
        if (sig !== s.nudge.sig) s.nudge = { ...noNudge(), sig };
        const n = s.nudge;
        // Son dürtmeden beri araç çağırdıysa ajan çalışmış, yalnız turu bitmiştir: hakkı yenilenir
        const calls = Number(flow.getMeta(db, `calls:${agent}`, "0"));
        if (calls > n.calls) { n.count = 0; n.calls = calls; }
        if (n.count >= MAX_SAME_NUDGES || n.total >= MAX_TOTAL_NUDGES) {
          if (now() - n.at < COOLDOWN_MS) continue;
          s.status = "stalled";
          if (!n.logged) { n.logged = true; flow.logEvent(db, "app", t("evStalled", { agent, what })); }
          continue;
        }
        if (n.at && now() - n.at < COOLDOWN_MS) continue;
        n.at = now();
        // Yalnız teslim edilen dürtme sayılır
        say(t("nudge", { what }), t("evNudge", { what }), () => { n.count++; n.total++; });
      }
    },
  };
  return api;
}

module.exports = { createReferee, AGENTS };
