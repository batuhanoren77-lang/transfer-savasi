# Transfer Savaşı Online

Hesap gerektirmeyen çok oyunculu futbol açık artırma oyunu. Herkes sadece takma ad yazar,
oda kodu veya linkle katılır. Bağımlılık yok: sadece Node.js 18+ yeterli.

## Bilgisayarında dene
    node server.js
Sonra http://localhost:3000 adresini aç. Aynı Wi-Fi'daki telefonlar `http://BILGISAYAR_IP:3000` ile girebilir.

## Arkadaşlarınla internetten oyna (Render, ücretsiz)
1. Bu klasörü bir GitHub deposuna yükle (github.com > New repository > dosyaları sürükle-bırak).
2. render.com'da hesap aç > New > Web Service > GitHub deponu seç.
3. Runtime: Node. Build Command: boş bırak (veya `echo ok`). Start Command: `node server.js`. Plan: Free.
4. Deploy bitince Render sana `https://xxxx.onrender.com` adresi verir. Bu linki arkadaşlarına gönder.

Alternatifler: Railway, Fly.io, Glitch, kendi VPS'in. Hepsi `node server.js` ile çalışır; PORT ortam değişkenini okur.

## Bilmen gerekenler
- Odalar sunucunun belleğinde tutulur. Sunucu yeniden başlarsa (ücretsiz Render 15 dk boşta kalınca uyur, kaydedilen oyun gider) devam eden oyunlar silinir. Oynarken sorun olmaz, uyanması ilk açılışta ~30 sn sürebilir.
- Bir oyuncu 30 sn içinde hamle yapmazsa otomatik pas / 1 jeton açılış yapılır; oyun kimseyi beklemez.
- Sayfayı kapatan oyuncu aynı tarayıcıdan linke tekrar girince kaldığı koltuğa döner.
- Futbolcu reyting ve değerleri yaklaşıktır (players.js). İstersen kendi listenle değiştirebilirsin.

## Dosyalar
- server.js: sunucu + oyun motoru (açık artırma, botlar, maç simülasyonu)
- index.html: oyun ekranı
- players.js: futbolcu havuzu
