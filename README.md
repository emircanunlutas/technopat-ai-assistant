# Technopat Sosyal AI Asistan

Technopat Sosyal moderasyon iş akışlarını hızlandırmak için geliştirilmiş, Chrome Manifest V3 tabanlı yapay zekâ destekli yardımcı eklenti.

## Özellikler

- Yapay zekâ ile başlık üretme ve başlık düzeltme
- Ana metin ve bilgi kutucuğu metinlerini düzenleme
- Tek komutla birden fazla düzenleme işlemini çalıştırma
- OpenAI API entegrasyonu ve görev bazlı model ayarları
- Başlıklardaki para ifadeleri ve karşılaştırma yapıları gibi anlam taşıyan öğeleri korumaya yönelik doğrulama katmanı
- XenForo/Technopat Sosyal sayfalarına entegre içerik araçları
- Kullanıcı bazlı kullanım/rol kontrolleri için Firestore REST entegrasyonu
- Chrome Manifest V3 service worker mimarisi

## Teknolojiler

JavaScript, Chrome Extensions (Manifest V3), OpenAI API, Firestore REST API, HTML/CSS ve XenForo tabanlı web arayüzü entegrasyonu.

## Kurulum

1. Depoyu klonlayın veya ZIP olarak indirin.
2. `background/firebaseConfig.example.js` dosyasını `background/firebaseConfig.js` adıyla kopyalayın.
3. Kendi Firebase Web App yapılandırmanızı bu dosyaya girin.
4. Chrome'da `chrome://extensions` sayfasını açın.
5. **Geliştirici modu**nu etkinleştirin.
6. **Paketlenmemiş öğe yükle** seçeneğiyle proje klasörünü seçin.
7. Eklenti arayüzünden kendi OpenAI API anahtarınızı ekleyin.

## Güvenlik

- OpenAI anahtarları kaynak koda gömülmemelidir.
- Kullanıcı tarafından girilen OpenAI anahtarları uzantının yerel depolama alanında tutulur.
- `background/firebaseConfig.js` Git tarafından yok sayılır; public repoya gerçek ortam yapılandırması koymayın.
- Firebase Web API anahtarı tek başına sunucu sırrı olarak değerlendirilmemelidir; **Firestore Security Rules** yine de doğru şekilde sınırlandırılmalıdır.
- Public sürümde yerel yetki/kullanım limiti bypass'ı varsayılan olarak kapalıdır.

## Repository yapısı

```text
background/   Service worker, OpenAI ve Firestore entegrasyonu
content/      Site içine enjekte edilen arayüz ve iş mantığı
popup/        Eklenti ayar arayüzü
shared/       Ortak yardımcı fonksiyonlar ve varsayılanlar
icons/        Eklenti ikonları
manifest.json Chrome Manifest V3 tanımı
```

## Public yayın öncesi kontrol listesi

- [x] Public pakette gerçek Firebase yapılandırması kaldırıldı
- [x] Gerçek API anahtarı/token için kaynak taraması yapıldı
- [x] `firebaseConfig.js` Git tarafından yok sayılıyor
- [x] Yerel yetki/kullanım limiti bypass'ı public sürümde varsayılan olarak kapalı
- [ ] Firestore Security Rules üretim ortamına göre gözden geçirilmeli
- [ ] Güncel ekran görüntüleri README'ye eklenebilir

## Geliştirici

**Emir Can Ünlütaş**

## Not

Bu depo bağımsız olarak geliştirilen bir moderasyon yardımcı aracını içerir. Technopat'ın resmî ürünü olduğu iddiasını taşımaz. Siteye özel entegrasyonlar ilgili platformun kuralları ve yetkilendirmeleri çerçevesinde kullanılmalıdır.
