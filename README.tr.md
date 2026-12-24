# DuoReview

**Claude Code, Codex ve Gemini işi bölüşsün, birbirinin işini incelesin, anlaşamazlarsa son kararı sana bıraksın.**

[English](README.md) · MIT · Node ≥ 22.13 · Windows ✔ · macOS/Linux: denenmedi, bkz. [Sınırlar](#sınırlar)

![DuoReview](docs/screenshot-tr.png)
*Ekran görüntüleri örnek verilerle hazırlanmıştır (`bench/demo.mjs`). Diğerleri: [görev ayrıntısı](docs/task-tr.png) · [notlar ve çapraz inceleme](docs/notes-tr.png).*

DuoReview bir [MCP](https://modelcontextprotocol.io) sunucusu ve küçük bir Electron uygulamasıdır.
`claude`, `codex` ve `agy` (Antigravity CLI, Gemini için) CLI'larını en çok üç terminalde yan yana çalıştırır ve hepsine ortak bir görev panosu verir.

## Neden

Kodu yazan model kendi kodunu incelediğinde kendi ödevini notlandırmış olur. Farklı şirketlerin modellerinin
kör noktaları farklıdır. Bu yüzden burada **her görevi başka bir şirketin ajanı inceler**: üç kişilik takımda Claude'unkini Codex,
Codex'inkini Gemini, Gemini'ninkini Claude; iki kişilik takımda ikisi birbirininkini.

- **Takımı seç.** Claude + Codex + Gemini ya da herhangi ikisi (üst çubuktaki menü). `agy` kurulu değilse takım Claude + Codex olarak gelir.
- **Önce hepsi düşünür.** Varsayılan açılışta her ajan talimatını kendi başına çalışır (kodu okur, istediysen internette araştırır) ve bir not yazar. Notlar hepsi yazana kadar birbirinden gizlidir; böylece sonraki öncekinin tekrarı olmaz. Sonra farkları tartışırlar; söz sırayla döner, son öneriyi yazan dışında herkes katılınca tartışma uzlaşmayla kapanır.
- **Kaptan + işçiler.** Bir ajan (hangisi olacağını sen seçersin) notları küçük görevlere çevirir ve dengeli böler. Öbür ajanlar plana katılmadan ya da itiraz etmeden kimse işe başlamaz.
- **Okuyabildiğin tartışmalar.** Notlar ve bütün tartışmalar *Notlar ve tartışma* sekmesinde yan yana durur, tek bir Markdown dosyasına aktarılır. Mesaj sınırına uzlaşmadan ulaşan tartışma *ayrışma* diye işaretlenir; nerede anlaşamadıklarını görürsün.
- **Çapraz inceleme.** Kimse kendi görevini incelemez. Yalnız `blocker` / `major` bulgular görevi durdurur, küçük notlar durdurmaz.
- **Özet değil kanıt.** Görev üstlenilirken ve gönderilirken sunucu çalışma ağacının anlık görüntüsünü alır (geçici bir git index'iyle; senin index'ine ve dosyalarına dokunmaz). İnceleyene görevin kendi diff'i gider, aynı klasördeki ortakların değişiklikleri (bu arada işini bitirenlerinki de) karışmaz; görevin `touches` listesi dışında değişen dosyalar (`unclaimed`) ve değiştirilen mevcut testler (`tests_changed`) ayrıca bildirilir. Diff yoksa nedeni yazar; uzun diff `status(id, diff)` ile parça parça okunur. Yeniden incelemede önceki bulgular da gelir.
- **Onay, incelenen şeye verilir.** Sunucu, güncel paketi almamış inceleyicinin hükmünü kabul etmez; dosyalar gönderimden sonra değiştiyse paketi yeniler, bunu denetleyemediyse düz `approve` kabul etmez. `blocker`/`major` ile, dayanaksız ya da hiçbir kriter denetlenemediği halde düz `approve` ile onay verilemez.
- **Kabul kriterleri.** Kaptan her göreve ölçülebilir `acceptance` kriterleri yazar. İnceleyen her birini `{ok, evidence}` ile işaretler (dosya:satır, komut çıktısı, test adı); karşılanmayan kriterle onay verilemez.
- **İyi fikir kaybolmaz.** İnceleyen aynı işin daha sade, hızlı ya da algoritmik olarak daha iyi bir yolunu görürse `alternative` alanına yazar. İş bitmiş sayılmadan önce kaptan bunu ya benimser (`adopt`: yeni görev olur, varsayılan olarak önerenin) ya da teknik gerekçeyle reddeder (`reject`); ikisi de kayda geçer.
- **Doğrulama kapısı.** İsteğe bağlı bir komut (ör. `npm test`) her `submit_task`'ta proje klasöründe çalışır; geçmezse görev sahibinde kalır, çıktı ve o sırada aynı klasörde süren ortak görevler ajana bildirilir. İlk plan yazılırken komut iş başlamadan bir kez çalışır; baştan var olan hata kaptana bildirilir, bir görevin suçu sayılmaz. İki doğrulama komutu aynı anda çalışmaz; süre sınırını (15 dakika) aşan komut alt süreçleriyle durdurulur.
- **Proje skill'leri.** Skill'ler düğmesi bir skill klasörünü (içinde `SKILL.md`) projeye kopyalar: Claude için `.claude/skills`, Codex ve Gemini (agy) için `.agents/skills`. Yalnız o klasörde geçerlidir, eklenti kurmak gerekmez.
- **Beraberlikte karar sende.** 3 inceleme turunda uzlaşılamazsa görev *ihtilaf* olur: kabul et, yeniden incelet ya da talimatınla geri gönder.
- **Dosya çakışma koruması.** Her görev dokunacağı dosyaları bildirir. Ortağın bitmemiş görevine (incelemede bekleyen dahil) çakışan bir göreve başlanamaz.
- **Kota farkındalığı.** 5 saatlik ve haftalık kullanım göstergesi vardır. 5 saatlik pencere %95'e ya da haftalık pencere %99'a gelince uygulama o ajanı dürtmeyi bırakır, boşuna token yakmaz; size haber verir ve pencere yenilenince sürdürür.
- **Görev bağımlılığı.** Bir görev, önce bitmesi gereken görevleri (`depends_on`; aynı plandakileri `key` ile) belirtebilir; onlar onaylanmadan başlatılamaz.
- **Token tasarrufu.** `submit_task`, `review_task`, `post_note`, `discuss` ve `post_tasks` cevabı sıradaki adımı taşır, `next_action` sıradaki görevi kendisi üstlenir; ölçülen basit görev senaryosu (üstlen, gönder, inceleyen uyanır, incele) dört araç çağrısıdır (`npm run tokens`); açılış, tartışma ve yeniden çalışma turları buna dahil değildir. Başlıkta her ajanın araç çağrısı sayısı ile giden/gelen karakteri görünür (MCP sunucusu sayar; token değildir). Görev tarifi oturumda bir kez gider (`status(id)` yeniden verir), cevaplar küçüktür. Ekonomik / dengeli / güçlü profiller tek tıkla seçilir. Model menüleri CLI'ların sunduğu bütün modelleri listeler (Codex'inkiler kendi önbelleğinden), her modelin desteklediği efor seviyeleriyle.
- **Ajanlar için üslup kuralları.** İki ajana giden kurallar kodda ve metinde alışılmış dolguyu yasaklar: kodu tekrar eden yorum, istenmemiş soyutlama ve dosya, giriş cümlesi, kapanış özeti, övgü, emoji. İnceleyen, istenmemiş dosyayı ve ilgisiz değişikliği `major` sayar.
- **CLI izin verdiği sürece global ayarlarına dokunmaz.** MCP bağlantısı oturum başına verilir (Claude'a `--mcp-config`, Codex'e `-c`). `agy` MCP sunucusunu ve araç iznini yalnız global ayarından okur; bu yüzden Gemini başlarken uygulama `duoreview` sunucusunu (`agy mcp add`) ve `mcp(duoreview/*)` iznini ekler, Gemini kapanınca ikisini de siler. Pano verisi projenin dışında tutulur, reponun kirlenmez.
- **Türkçe ve İngilizce** arayüz, prompt ve araç metinleri (üst çubuktaki dil menüsü).
- **Boyutlandırılabilir çalışma alanı.** Ajan bölmelerinin arasındaki ve yan panelin yanındaki ayırıcılar sürüklenir (çift tıklama eşitler); `A−` / `A+` ya da Ctrl + tekerlek tek bir terminalin yazı boyutunu değiştirir (9–24); *Büyüt* tek ajanı gösterir; mesaj kutusu bölmenin yarısına kadar büyür. Boyutlar hatırlanır.
- **İnceleyen görünür ve değiştirilebilir.** İncelemedeki ya da düzeltmedeki görevde kimin incelediği yazar. O ajanın kotası dolduysa ya da kapalıysa görevi açıp takımdan başka birini inceleyici seçersin; görevin sahibi seçilemez. Bekleyen, çalışılan ya da düzeltmedeki görev aynı yerden başka bir ajana verilir; yarım kalan değişiklikler görevin diff'inde kalır.
- **Biten panoda yeni talimat baştan başlar.** Bütün görevler bitmişken talimatı değiştirirseniz *Takımı başlat* yeni bir açılış ve plan yapar; eski görevler ve notlar panoda kalır.
- **Görev ayrıntısı.** Panodaki göreve tıklayınca tarifi, kabul kriterleri ve inceleyenin her biri için yazdığı kanıt, özet, inceleme geçmişi ve görevin kendi diff'i açılır.
- **Oturum yeniden açılınca sürer.** Durmuş ajanın düğmesi *Sürdür* olur ve önceki CLI oturumuna devam eder; *Yeni oturum* (ya da *Takımı başlat* yanındaki *Yeni oturumlarla*) temiz başlatır. Takım çalışırken yeniden açılan ajana rolü ve talimat yeniden gider. Neyin sürdürülebildiği [Sınırlar](#sınırlar) bölümünde.
- **Subagent kuralı.** *Gelişmiş* altında ajanlara kendi subagent'ları için ne söyleneceğini seçersin: kapalı, yalnız araştırma (varsayılan) ya da ayrıca üstlendikleri görevin dosyalarına yazma. Subagent'lara DuoReview araçlarını çağırmamaları söylenir. Bu, kurallardaki bir talimattır; teknik engel değildir.
- **Kurulum denetimi.** Açılışta uygulama her CLI'yı `--version` ile çalıştırır; eksik CLI o ajanın çubuğunda ve boş panoda, ilk kullanım için üç adımlı yönergenin yanında gösterilir.
- **Bildirim.** Pencere odakta değilken bir ajan onayını bekliyorsa, dürtmelere yanıt vermiyorsa, kotası dolduysa ya da kapandıysa, bir görev ihtilafa düştüyse ya da takım işi bitirdiyse masaüstü bildirimi gelir ve görev çubuğu simgesi yanıp söner.
- **Üstte daha az denetim.** Üst çubukta proje, takım, kaptan, dil ve *Takımı başlat* kalır; modeller, inceleme kipi, açılış, doğrulama komutu, subagent kuralı, skill'ler ve pano sıfırlama *Gelişmiş* altındadır.

## Hızlı başlangıç

Gerekenler: Node.js ≥ 22.13, kurulu ve giriş yapılmış `claude` ve `codex` CLI'ları. Gemini için kurulu ve giriş yapılmış Antigravity CLI (`agy`);
Google, Gemini CLI'yi kişisel hesaplara kapattığı için DuoReview `agy`yi kullanır. Windows'ta: `irm https://antigravity.google/cli/install.ps1 | iex`, sonra giriş için bir kez `agy` çalıştır.

GitHub'da *Code → Download ZIP* ile indirip aç; ZIP yalnız uygulamanın çalışması için gerekenleri içerir. Testleri ve karşılaştırma aracını da istiyorsan (`npm test`, `npm run bench`, `bench/demo.mjs`) depoyu klonla. Sonra o klasörde:

```powershell
npm install
npm run app -- --project "C:\projenin\yolu"
```

Boş pano adımları ve hangi CLI'ların bulunduğunu gösterir. Takımı ve kaptanı seç, talimatı yaz ("giriş sayfası ve testlerini ekle" ya da "projeyi analiz edin, eksikleri çıkarın") ve **Takımı başlat**'a bas.
Uygulama ajanları proje klasöründe başlatır, MCP sunucusunu bağlar ve her terminale tek kısa satır yazar; kurallar ve talimatın ajanlara MCP sunucusundan gider.

Açılışın (*Gelişmiş* altında) üç ayarı var. *Hepsi incelesin, tartışsın* varsayılandır ve daha çok token harcar: ajan başına bir inceleme, açılış ve plan için en çok dörder mesaj (üç ajanda altışar). *Çapraz inceleme (iddia iddia)* serbest tartışmanın yerini alır: her analiz teknik iddialarını (`C` kimlikli) listeler; her ortak her iddiaya kanıtla hüküm verir (`agree`, `disagree`, `unsure`, `alternative`); yalnız itirazlı iddialar sahibine döner, sahibi savunur, düzeltir ya da geri çeker; sonra itiraz edenler yeniden hükmeder, toplam en çok iki hüküm turu. Kaptan kabul edilen, reddedilen ve çözülemeyen iddiaları, eksik kanıtları ve gerekli doğrulamaları yazar (`post_consensus`), sonra planlar. Her iddia, hüküm, savunma ve kararın kimliği vardır ve neye cevap verdiğini taşır; sunucu hangi içeriği hangi ajana teslim ettiğini kaydeder. Notlar sekmesi ve Markdown dışa aktarma tüm kaydı gösterir. *Yalnız kaptan planlasın* bunların hepsini atlar, doğrudan görev panosuna geçer.

Hakem bir ajanın terminaline yalnız ajan boştayken ve ekranda onay sorusu ya da menü yokken yazar (Codex'in açılıştaki güncelleme ve klasöre güven menüleri ile `agy`nin klasöre güven sorusu dahil). Enter'a basmadan önce yankının durulmasını bekler; çünkü Codex hızlı gelen karakterlerin arasındaki Enter'ı satır sonu sayar. Terminalde göndermediğiniz bir mesaj varken yazmaz. 3 dürtmeye hiç araç çağırmadan kalan ya da 12 dürtmeden sonra hâlâ aynı adımda olan ajan *yanıt vermiyor* olarak görünür.

| Komut | Ne yapar |
|---|---|
| `npm run build` | MCP sunucusunu derler (`tsc`) |
| `npm start` | MCP sunucusunu tek başına çalıştırır (`AGENT_ID` ve `DUOREVIEW_DIR` gerekir) |
| `npm test` | Derler ve tüm testleri çalıştırır (model kotası harcamaz) |
| `node bench/demo.mjs <klasör> --lang tr` | `<klasör>` içine demo panosu yazar ve ekran görüntüsü komutunu basar (aşağıda) |

Ekran görüntülerini yeniden üretmek için (`npm run build` sonrası; `DUOREVIEW_FAKE=1` ajanlar yerine `cmd.exe` açar, demo kendi profil klasörünü kullandığı için uygulamanın ayarlarına dokunulmaz):

```powershell
node bench/demo.mjs bench/work/demo-tr --lang tr --shots docs   # demo panosu + docs/task-tr.png, docs/notes-tr.png
$env:DUOREVIEW_FAKE = "1"
$d = "$PWD\bench\work\demo-tr"
npx electron . --user-data-dir=$d\profile --project $d\shop --data $d\data --lang tr --screenshot docs/screenshot-tr.png
```

İngilizce takım için `--lang en` ve `demo-en` kullan. `--data <klasör>` uygulamayı seçtiğin pano klasörüne yönlendirir; `--screenshot <dosya>` pencereyi kaydedip çıkar.

MCP araçları: `next_action`, `post_tasks`, `assign_task`, `drop_task`, `claim_task`, `submit_task`, `review_task`, `status`, `post_note`, `discuss`, `open_thread`, `read_thread`, `assess`, `rebut`, `post_consensus`, `read_claims`, `send_prompt`, `read_inbox`, `triage`.

Uygulama olmadan MCP kullanımı ve ayar örneği için [İngilizce README](README.md#using-the-mcp-server-without-the-app) bölümüne bak.
Ajanların izlediği döngü [TEAM.md](TEAM.md) dosyasındadır.

## SWE-bench ile ölçüm

`bench/swebench.mjs` aynı SWE-bench örneklerini tek ajanla ve takımla çözdürür, yamaları SWE-bench biçiminde yazar, resmi değerlendirmeyle puanlar ve koşuları karşılaştırır.
CLI'ları tek seferlik kiplerinde sürer (`claude -p --resume`, `codex exec resume`, `agy -p --conversation`): terminal ve onay sorusu yoktur.
**Claude ve agy izin denetimi kapalı çalışır** (CLI'larında çalışma klasörü sandbox'ı yok): `~/.duoreview-bench` altındaki atılabilir klonlarda (`--clones <klasör>`), senin kullanıcı yetkilerin ve ortam değişkenlerinle. Codex kendi `workspace-write` sandbox'ında çalışır (`--codex-sandbox danger-full-access` kapatır). Bunu kabul ettiğin bir sanal makinede ya da konteynerde kullan; `run`, `--yes` olmadan çalışmaz.

```powershell
npm run bench -- fetch --dataset verified --per-repo 1         # her depodan bir örnek -> bench/work/data
npm run bench -- run --mode gold                               # resmi düzeltmeler (ajan yok)
npm run bench -- eval --name gold                              # bu makinede hangi örnekler geçebiliyor
npm run bench -- run --mode claude --valid --yes               # taban: yalnız Claude, yalnız resmi düzeltmesi geçen örnekler
npm run bench -- run --mode codex --valid --yes                # taban: yalnız Codex
npm run bench -- run --mode team --team claude,codex --valid --yes # DuoReview takımı
npm run bench -- eval --name claude                            # Docker'da resmi değerlendirme (her koşu için)
npm run bench -- report                                        # bench/work/report.md
```

Önce resmi düzeltmeleri değerlendir: bazı testler ağ ya da yerel Docker'ın sağlamadığı bir ortam ister; resmi düzeltmesi burada geçmeyen örneği kimse çözemez. `--valid` yalnız `gold` koşusunda çözülenleri bırakır.
Her örnek taban commit'inde geçmişsiz açılır; ajan düzeltmeyi `git log` ile bulamaz; klonlar bu deponun dışında durur, böylece `CLAUDE.md`'sini okumaz ve veri setinin yanında olmaz. Talimat sorun metnidir; ipuçları ve gizli testler gösterilmez.
Seçenekler ve değerlendirme ayrıntısı [İngilizce README](README.md#benchmarking-on-swe-bench) içinde. Durdurulan koşu yalnız aynı ayarlarla kaldığı yerden sürer; CLI hatası (kota, giriş, ağ) sonuç sayılmaz, yeniden denenir. `--repeat 3` her örneği üç kez koşar ve `report` çözme oranını, her seferinde çözülenleri ve yalnız bazen çözülenleri gösterir, koşuları aynı örneklerde ikişer ikişer karşılaştırır (fark, %95 aralık, işaret testi) ve şanstan ayırt edilemeyen farkı söyler; `--self-review` tek ajana kendi işini inceleyeceği ikinci bir tur verir.

## Sınırlar

- **Windows**'ta geliştirildi ve denendi. macOS/Linux'ta `claude`/`codex` `PATH` üzerinden aranır, ama gerçek bir Mac veya Linux makinede henüz çalıştırılmadı (CI, Electron gerektirmeyen testleri Ubuntu'da koşar). Geri bildirim memnuniyetle.
- CLI alışılmadık bir yere kurulduysa yolu ver: `DUOREVIEW_CLAUDE_BIN=/yol/claude`, `DUOREVIEW_CODEX_BIN=/yol/codex`, `DUOREVIEW_GEMINI_BIN=/yol/agy`.
- Ajanlar aynı çalışma klasörünü paylaşır (çakışma git worktree ile değil, `touches` denetimiyle önlenir).
- İki ya da üç ajan: Claude Code, Codex CLI ve Antigravity CLI üzerinden Gemini.
- Oturum sürdürme: Claude, uygulamanın verdiği oturum kimliğiyle devam eder. Codex yalnız, uygulama bu projeye ait ve o oturumun ilk `next_action` cevabında DuoReview'in döndürdüğü etiketi içeren tam bir Codex oturum günlüğü bulursa sürdürülür; bulamazsa yeni oturum açılır. Gemini de aynı yolla eşlenir: etiketi içeren tek `agy` konuşması sürdürülür.
- Subagent kuralı ajanların kurallarındaki bir metindir. MCP sunucusu subagent'ı üst ajandan ayıramaz, uygulama da subagent'ın araçlarını ya da dosya erişimini kısıtlamaz.
- Gemini'nin MCP kaydı global olduğu için Gemini'yi aynı anda tek bir DuoReview penceresinde çalıştır. Çöken bir oturumdan kalan kayıt, Gemini bir sonraki kapanışında silinir. Gemini göstergesi `agy usage`'dan gelir, iki dakikada bir yenilenir ve seçili modelin kota grubunu gösterir. `agy` 1.6.4 ile denendi; eski sürümlerde `agy usage` ya da uygulamanın `agy`nin cevap beklediğini anladığı durum kodları olmayabilir.
- Şimdilik yalnız kaynak koddan dağıtım: ZIP'i indir ya da klonla, `npm install` ve `npm run app`. npm paketi veya kurulum dosyası henüz yok.
- `node:sqlite` Node'da hâlâ deneysel, bu yüzden bir uyarı görürsün.

## Güvenlik

Ajanlar **senin** kullanıcı haklarınla **senin** proje klasöründe çalışır. Codex'te DuoReview MCP araçları otomatik onaylıdır
(`default_tools_approval_mode="approve"`), Claude'da yalnız `mcp__duoreview` araçları önceden izinlidir, Gemini çalışırken `permissions.allow` içinde `mcp(duoreview/*)` durur. Diğer her şey CLI'ların
normal onay sorularından geçer. Hakem, bir onay sorusuna senin yerine Enter'a basmaz.
Kimlik bilgileri CLI'ların kendi kayıtlarında (`~/.claude`, `~/.codex`, `~/.gemini`) kalır; DuoReview bunları okumaz, saklamaz, göndermez (yerel Codex dosyalarından göstergeler için kullanım yüzdelerini, menü için model adlarını, oturumu sürdürmek için kendi oturum etiketini okur). DuoReview'in kendisi ağa çıkmaz; Gemini'nin model menüsü ve kotası için `agy models` ve `agy usage` çalıştırır, onlar da Google'ın sunucularına sorar. Gemini oturumunu sürdürmek için, başlatmadan sonra değişen `agy` konuşma dosyalarında kendi oturum etiketini arar.
Bir kodlama ajanının düzenlemesine razı olacağın projelerde kullan, commit ve push'u elle yap.

## Yol haritası

- Ajan başına git worktree, diff görünümü ve birleştirme adımı
- macOS/Linux desteği

## Lisans

[MIT](LICENSE)
