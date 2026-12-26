# Mortskin: Plan

Durum: A–D, `.modpkg` desteği, mod onarma, ışık, materyaller, animasyon, doku düzenleme, karşılaştırma, PNG indirme, üç dilli arayüz,
efektler ve sesler uygulandı. Tarayıcıda ve gerçek dosyalarla doğrulandı; oyunun içinde denenmedi. `.glb` desteği gereksiz olduğu için kaldırıldı.

## 1. Format araştırması

İncelenen kaynak: [LeagueToolkit](https://github.com/LeagueToolkit) organizasyonu (25 Aralık 2026).

| Depo | Dil | Lisans | Karar |
| --- | --- | --- | --- |
| `league-toolkit` | Rust | **Apache-2.0** | **Kullanılıyor.** WAD, SKN, SKL, ANM, TEX, DDS ve BIN'in tamamını okuyor; etkin geliştiriliyor |
| `league-mod` (`ltk_fantome`) | Rust | **Apache-2.0** | Kod alınmadı; `.fantome` düzeni için referans alındı |
| `LeagueToolkit` | C# | GPL-3.0 | Kullanılmıyor |
| `Fantome`, `cslol-manager` | C#, C++ | GPL-3.0 (cslol DLL'i ayrıca ek koşullu) | Kullanılmıyor; ikisi de arşivlenmiş |
| `wadtools`, `ltk-manager` | Rust, TypeScript | GPL-3.0 | Kullanılmıyor |

GPL kodu projenin tamamını GPL yapacağı için hiçbir GPL depodan kod alınmıyor.

### Seçilen parser

`league-toolkit` crate'leri: `ltk_wad`, `ltk_mesh`, `ltk_anim`, `ltk_texture`, `ltk_meta`, `ltk_hash`, `ltk_modpkg`, `ltk_wwise`.
Wwise Vorbis sesleri `ww2ogg` crate'i (BSD-3-Clause) ile Ogg'a çevriliyor.
Tarayıcıda çalışması için WebAssembly'ye derleniyorlar. `ltk_wad`, C ile yazılmış zstd yerine
`rust_backend` (`ruzstd`) seçeneğiyle derleniyor; böylece clang gerekmiyor.

Diğer kütüphaneler: Three.js (MIT, 3B görüntü) ve fflate (MIT, zip). İkisi de `web/vendor` içinde,
sayfa internete bağlanmıyor.

### Formatlar

- **.fantome**: zip. `META/info.json` (`Name`, `Author`, `Version`, `Description`),
  isteğe bağlı `META/image.png`, `WAD/`, `RAW/` ve LeagueToolkit eki olan `WAD_<katman>/`.
  `WAD/X.wad.client` ya paketlenmiş tek bir dosya ya da açık bir klasör olabilir; ikisi de okunuyor.
- **.wad.client**: dosya adlarını değil, yolların xxh64 özetlerini tutar. Skin listesi için
  `data/characters/<şampiyon>/skins/skin<N>.bin` yollarının özetleri aranıyor. Ayrı bir hash listesi gerekmiyor.
- **skin<N>.bin**: skinin model, iskelet, doku ve animasyon dosyalarını gösterir. Güncel oyun verisi doku ve
  animasyonlara yol yerine doğrudan 64 bit WAD özetiyle başvuruyor; ikisi de destekleniyor.

## 2. Mimari

```
wasm/   Rust: ltk_* crate'lerinin üstünde ince bir köprü
web/    derleme adımı olmayan statik sayfa
  worker.js    WASM, WAD okuma, çözme ve paketleme (arayüz donmasın diye ayrı iş parçacığı)
  fantome.js   .fantome ve .modpkg paketlerini ortak yapıya çevirir
  zip.js       bozuk zip dosyalarını da kurtarabilen okuyucu
  repair.js    denetim ve onarım; repair-ui.js penceresi
  viewer.js    Three.js
  effects.js   efekt listesi, renklendirme ve görsel değiştirme (worker); effects-ui.js sekmesi, particles.js önizlemesi
  sounds.js    ses olayları ve değiştirme (worker); sounds-ui.js sekmesi
  i18n.js      dil seçimi ve metinler; locales/ içinde en, tr, ru
  paint.js     renk ayarı, fırça ve geçmiş (yalnızca hesap); editor.js doku düzenleyicinin arayüzü
  compare.js   yan yana karşılaştırma; kamera eşlemesi viewer.js içinde, onarım penceresiyle ortak
  png.js       kayıpsız görsel okuma ve PNG yazma (2B tuval saydam piksellerin rengini siler)
  library.js   IndexedDB
  app.js       arayüz
```

## 3. Özellikler

- **A. .fantome:** bilgi ve kapak, 3B model, animasyon. Modda model yoksa şampiyonun WAD kopyası
  istenir; modun dosyaları bunun üstüne bindirilir.
- **B. Kütüphane:** dosyanın kendisi IndexedDB'de; şampiyon filtresi, arama, silme.
- **C. Oyun skinleri:** seçilen WAD kopyasındaki skinler listelenir ve gösterilir.
- **D. Dışa aktarma:** bilgi, kapak ve doku düzenlenebilir; sonuç `.fantome` olarak indirilir.
  Oyun skininden yalnızca değiştirilen dosyalar pakete girer, Riot'un diğer dosyaları kopyalanmaz.
- **Işık:** her parçanın gölgesiz ve gölgeli iki malzemesi vardır, ışık ayarı
  aralarında geçer; parlaklık pozlama değeridir ve %100 iken renkleri değiştirmez.
- **Materyaller:** listedeki satır modelin materyalidir; doku dosyasını birden çok materyal paylaşabilir.
- **Doku düzenleme:** boya, renk ayarlı özgün dokunun üstünde ayrı katmandır; ikisi birbirini bozmaz. Geçmiş yalnızca
  dokunulan 128×128 kareleri saklar. Sonuç `Uygula` ile bir kez sıkıştırılır.
- **Efektler:** skinin `ResourceResolver` kaydı efektlerini adlandırır. Renkler `.bin` içinde, dokular ise efektin kendi kopyasında
  (`assets/mortskin/…`) değişir; aynı dokuyu kullanan başka efektler etkilenmez. Her değişiklik özgün dosyadan yeniden hesaplanır.
- **Sesler:** olay adları ve banka yolları skinin `bankUnits` alanından gelir. Yeni ses, özgünün örnekleme hızında 16 bit PCM olarak bankaya
  ya da `.wpk` paketine yazılır; olay bankasında o sesin kodeği PCM yapılır. Seslendirme, dil WAD'ına (`Talon.tr_TR.wad.client`) yazılır.

## 4. Sınırlar

- Oyun klasörüne yazan veya oyuna mod yükleyen kod yok. Sayfa yalnızca seçilen dosyayı okuyabilir;
  dosya sistemi yazma API'leri kullanılmıyor. Çıktı normal bir tarayıcı indirmesidir.
- İz ve ışın türü efektler ile özel shader'lar önizlemeye dahil değil.

## 5. Doğrulama

- Parser'lar gerçek WAD dosyalarının geçici kopyalarıyla (`wasm/tests/real_wads.rs`, `real_effects_sounds.rs`),
- arayüz başsız Edge ile,
- dışa aktarılan paketler LeagueToolkit'in kendi `ltk_fantome` okuyucusuyla denendi.

## 6. Mod onarma

Kurallar sabit bir yama listesinden değil, seçilen güncel WAD'dan çıkarılır: hangi alanın hangi türde olduğu, hangi
dosyaların ve bağlantıların var olduğu oradan öğrenilir. Sonucu kesin olmayan hiçbir değişiklik onaysız yapılmaz.

İncelenen topluluk araçları yalnızca **bilinen sorunların listesi** için okundu, kod alınmadı:

| Araç | Lisans | Sonuç |
| --- | --- | --- |
| [LtMAO](https://github.com/GuiSaiUwU/LtMAO) | GPL-3.0 | Kod alınmadı |
| [Hematite](https://github.com/RitoShark/Hematite) | Belirsiz | Kod alınmadı |
| [ReysRitoFixer](https://github.com/TheKillerey/ReysRitoFixer) | Yok | Kod alınmadı |
| [fixer-custom-skin-fantome](https://github.com/joaoguilherme-devsec/fixer-custom-skin-fantome) | Yok | Kod alınmadı |

Doğrulama: `mod-tests` modları ve bilerek bozulmuş kopyaları onarıldı; çıktılar LeagueToolkit'in kendi okuyucularıyla açıldı.
