# Security Policy

## Secrets

Bu repoya OpenAI anahtarları, oturum bilgileri, erişim tokenları veya özel Firebase yönetici kimlik bilgileri commit etmeyin.

`background/firebaseConfig.js` ortam özelinde tutulur ve `.gitignore` ile hariç bırakılmıştır.

## Firebase

Firebase Web App yapılandırma değerlerinin istemci uygulamalarında görünür olması normaldir; veriye erişimin güvenliği Firestore Security Rules ile sağlanmalıdır. Public yayın öncesinde koleksiyonların anonim okuma/yazmaya açık olmadığını doğrulayın.

## Site entegrasyonu

Eklentiyi yalnızca erişim ve kullanım yetkinizin bulunduğu hesaplarda/sistemlerde kullanın.
