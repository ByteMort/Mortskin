# Mortskin

League of Legends skin modlarını tarayıcıda açar, 3B gösterir; düzenlemeni, denetlemeni, onarmanı ve `.fantome` olarak paketlemeni sağlar.
Arayüz Türkçe, İngilizce ve Rusçadır. *[English](README.md)*

![Kütüphane](docs/screenshots/tr/library.png)

## Çalıştırma

`start.cmd` dosyasına çift tıkla. Sayfa `http://localhost:8123` adresinde açılır; ek kurulum gerekmez. Sunucuya yalnızca bu bilgisayardan
erişilebilir, sayfa internete bağlanmaz. Dili sağ üst köşeden seç.

Uygulama oyun klasörüne yazmaz ve oyuna mod yüklemez.

## Pencere

| Bölüm | Ne işe yarar |
| --- | --- |
| Üst çubuk | Açık skinin adı, **Kapat**, **Kütüphaneye kaydet**, **.fantome indir**, dil |
| Sol | Skin seçimi: kendi **Kütüphane**n ya da bir şampiyonun **Oyun skinleri** |
| Orta | 3B görüntü. Sürükleyerek döndür, tekerlekle yakınlaştır, sağ tuşla kaydır |
| Sağ | Açık skinin parçaları: **Dokular**, **Efektler**, **Sesler**, **Paket** |

`.fantome`, `.modpkg`, `.wad.client` ve görsel dosyalarını sayfaya sürükleyip bırakabilirsin.

## İlk skinini yap

1. Oyun klasöründe `Game\DATA\FINAL\Champions` klasörünü aç ve şampiyonun dosyasını (ör. `Talon.wad.client`) başka bir klasöre **kopyala**. Adını değiştirme.
2. **Oyun skinleri → WAD kopyası seç** ile kopyayı aç, listeden bir skin seç.
3. Sağ taraftan dokuları, efektleri veya sesleri değiştir.
4. **Paket** sekmesinde ad ve yazar yaz, kapak seç.
5. Sonra devam etmek için **Kütüphaneye kaydet**, hazır modu almak için **.fantome indir**.

## Kütüphane

Eklediğin modlar ve kaydettiğin skinler burada durur. **Mod ekle** `.fantome` ve `.modpkg` açar. Ada, yazara veya açıklamaya göre ara,
şampiyona göre filtrele. Kalkan simgesi modu denetler ([Denetim ve onarım](#denetim-ve-onarım)), çöp kutusu ikinci tıklamada siler.

**Kütüphaneye kaydet** indirdiğin modun üstüne yazmaz: ilk kayıtta bir kopya oluşur, sonraki kayıtlar o kopyayı günceller.
Dosyalar tarayıcının alanında durur; tarayıcı verilerini temizlersen kütüphane de silinir.

Bazı modların kendi modeli yoktur. Sayfa o zaman şampiyonun `.wad.client` kopyasını ister ve modu onun üstünde gösterir.

## Oyun skinleri

![Oyun skinleri](docs/screenshots/tr/game.png)

Seçtiğin WAD kopyasındaki bütün skinleri listeler. Skinler oyun içi kod adlarıyla (`TalonSkin05`) görünür, çünkü mağaza adları dosyada yoktur.
Üst çubuktaki **Kapat** skini ve WAD dosyasını kapatır.

## Dokular

Bir materyal seç; parça modelde kısa süre parlar. **Görsel yükle** PNG, JPG, WebP, `.tex` ve `.dds` kabul eder. **PNG indir** dokuyu
başka programda düzenleyebilmen için kaydeder. **Özgün dokuya dön** değişikliği geri alır. **Parçalar** listesinden modelin parçalarını
gizleyip gösterebilirsin; bu yalnızca önizlemeyi etkiler.

**Boya** düzenleyiciyi açar. Solda doku, sağda her değişikliği izleyen model vardır:

![Doku düzenleyici](docs/screenshots/tr/editor.png)

- **Renk ayarı** dokunun tamamını değiştirir, fırça izlerine dokunmaz.
- **Fırça:** Alt + tıklama renk alır, tekerlek yakınlaştırır, sağ tuş kaydırır, `Ctrl+Z` / `Ctrl+Y` geri alır ve yineler.
- **Uygula** sonucu kaydeder, **Vazgeç** siler.

## Efektler

![Efektler](docs/screenshots/tr/effects.png)

Skinin parçacık efektleri. Renkli kareler efektin ana renklerini gösterir. Birini seçince modelin çevresinde oynar.

- **Ton, doygunluk, parlaklık** renkleri değiştirir; önizleme sen kaydırırken değişir.
- **Bu renkleri tüm efektlere uygula** aynı ayarı bütün skine uygular.
- **Görseller:** değiştirmek için birine tıkla. Renk ayarı senin görseline de uygulanır.
- **Bu efekti eski hâline getir** ve **Tüm efektleri eski hâline getir** değişiklikleri geri alır.

Skinler (örneğin kromalar) çoğu zaman aynı efekt dosyasını paylaşır. Sayfa kaç skinin daha değişeceğini yazar.

## Sesler

![Sesler](docs/screenshots/tr/sounds.png)

Skinin ses olayları. ▶ oyunun yaptığı gibi çeşitlerden birini çalar. Bütün çeşitleri görmek için satıra tıkla; her birini
dinleyebilir, kendi dosyanla (WAV, MP3, OGG ve benzeri, en fazla 60 saniye) değiştirebilir veya indirebilirsin.

Seslendirmeler her oyun dili için ayrı bir dosyadadır, örneğin `Talon.tr_TR.wad.client`. **Seslendirme WAD kopyası seç** ile eklenir.
Değiştirilen seslendirmeyi yalnızca oyunu o dilde oynayanlar duyar.

## Paket

![Paket](docs/screenshots/tr/package.png)

Modun adı, yazarı, sürümü, açıklaması ve kapağı. Kapağı 3B görüntüden de alabilirsin. Oyun skininden yalnızca değiştirdiğin dosyalar pakete girer;
açtığın bir modun diğer dosyaları olduğu gibi korunur.

## Görüntünün altındaki çubuk

- **Animasyon:** listeden seç, duraklat, başa al veya 0,1× ile 3× arasında oynat.
- **Ortala** kamerayı modele geri getirir.
- **Karşılaştır** solda özgün hâli, sağda senin hâlini gösterir:

  ![Karşılaştırma](docs/screenshots/tr/compare.png)
- **Işık** parlaklığı, gölgelendirmeyi ve ışığın yönünü ayarlar. Yalnızca önizlemeyi etkiler.
- **Görüntüyü indir** görünümü saydam arka planlı PNG olarak kaydeder.

## Denetim ve onarım

![Denetim](docs/screenshots/tr/check.png)

Kütüphanede modun yanındaki kalkana tıkla ve şampiyonun güncel WAD kopyasını seç. Her sorun otomatik düzeltilebilir, onayını bekliyor ya da
düzeltilemez olarak işaretlenir. **Onar** önce nelerin değişeceğini gösterir, sonra yeni bir dosya yazar. Özgün moda dokunulmaz.
Ardından iki hâli yan yana karşılaştırabilirsin.

## Bilinen sınırlar

- Dışa aktarılan modlar yeniden açılıp doğrulanır ama **oyunun içinde denenmedi**. Bu özellikle efekt ve ses değişiklikleri için geçerli.
- Efekt önizlemesi yaklaşıktır. İzler ve ışınlar gösterilmez (kaç tane olduğu yazılır), özel shader'lar canlandırılmaz.
  Bunları kullanan parçalar oyunda farklı görünebilir.
- Değiştirilen sesler sıkıştırılmadan saklanır; uzun dosyalar modu büyütür.
- Fırça saydamlığı değiştirmez; saydam yerlere sürülen boya modelde görünmez.
- Katmanlı modlarda yalnızca ana katman önizlenir; diğerleri dışa aktarırken korunur.
- Denetim tek bir şampiyon WAD'ına bakar; başka WAD'lardaki dosyaları doğrulayamaz.

Derleme, testler ve üçüncü taraf lisansları için [README.md](README.md#development) dosyasına bak.

## Lisans

Herkes ücretsiz kullanabilir ve değiştirmeden paylaşabilir. İzinsiz kodu değiştirmek veya değiştirilmiş sürüm yayımlamak yasaktır.
Mortskin ile yaptığın skinler sana aittir. Ayrıntılar: [LICENSE](LICENSE) (İngilizce).
