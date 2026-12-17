// Built-in Kıbleteyn content: exact copy of departments, programCategories and programs in app/page.tsx
// (native: lib/domain/kibleteyn/kibleteyn_data.dart). Task ids are POSITIONS in the visible list, so
// order and wording must stay identical; tests/mcp.test.mjs fails if this drifts from page.tsx.
export type DepartmentDef = { id: string; title: string; summary: string; tasks: readonly string[] };
export const DEPARTMENTS: readonly DepartmentDef[] = [
  {
    id: "general",
    title: "Genel Operasyon",
    summary: "Güncel operasyon, stok ve iletişim hazırlıkları",
    tasks: [
      "14 Aralık ve Ocak programındaki eksik T.C.'leri iste",
      "Ravza sistemi yap",
      "Çanta stokla",
      "Uygulama için taslak hazırla",
      "WhatsApp mesaj taslağı hazırla",
    ],
  },
  {
    id: "assistant",
    title: "Turasistan",
    summary: "Hesap, bayi, fatura ve şirket yönetimi",
    tasks: [
      "Yenişehir İsmail'in hesap kısıtlamalarını ayarla",
      "Hesap bilgilerini kendisiyle paylaş",
      "Gruplara bayi atamalarını kontrol et",
      "Fatura oluşturma sistemini düzenle",
      "Yeni şirket ekle",
    ],
  },
  {
    id: "web",
    title: "Web Sitesi",
    summary: "Senkronizasyon, içerik, kayıt ve mesajlaşma sorunları",
    tasks: [
      "Turasistan ve web sitesini senkron hale getir",
      "Tarihleri güncelle",
      "Ulaşım güzergâhlarını düzenle",
      "Dolar kuru bölümünü kaldır veya güncelle",
      "Ekim sonrası yürüme mesafeli ve 5 yıldız programlarını ekle",
      "Çağrı talebinin hangi programdan geldiğini göster",
      "Mesajlarda telefon numarasının görünmemesi problemini çöz",
      "İletişim formunun otomatik maili iki kere göndermesini düzelt",
      "Mesajlara cevap verememe problemini çöz",
      "Görsel maksimum 256 boyut problemini düzelt",
      "Kayıttan sonra banka bilgileri / mesaj / destek / bildirim problemlerini kontrol et",
      "Aylık kategorilerin İngilizce karşılıklarını ekle",
      "İngilizcesi olmayan alanları tamamla",
      "Program önizleme yazılarını düzenle",
      "Referanslar sayfasını güncelle",
      "Footer'daki Keşfet ve Bilgiler kısmını düzenle",
      "Politikaların içeriklerini güncelle",
      "Banner ve kampanya eşleşmesini düzenle",
      "Broşür PDF'ini yükle",
      "Ramazan uzak servisli programı ekle",
      "Senkronizasyon, giriş ve kayıt problemlerini genel olarak kontrol et",
    ],
  },
  {
    id: "design",
    title: "Tasarım",
    summary: "Dua içerikleri ve görsel sunum çalışmaları",
    tasks: [
      "Mehmet Bey'in gönderdiği duaları güzel bir görünüme kavuştur",
    ],
  },
];

export type CategoryDef = { name: string; tasks: readonly string[] };
export const TOUR_CATEGORIES: readonly CategoryDef[] = [
  {
    name: "Vize",
    tasks: [
      "Nusuk'ta grup oluştur",
      "Grup numaralarını Turasistan'a yaz",
      "Vize için Mofa'ya gönderim yap",
      "Vize grubu bilgi mesajını Fatih abiye gönder",
      "Mofa'da send group üzerinden vize gönderimini kontrol et",
      "Vizeleri pasaportlara yerleştir",
      "Vize ödemesini yap",
    ],
  },
  {
    name: "Diyanet Kartı",
    tasks: [
      "Grup numaralarına göre Diyanet'e gönder",
      "Diyanet üzerinden grup oluştur",
      "Yabancı uyruklu pasaportlar için sistemden kimlik numarası oluştur",
      "Sigorta isim listesini doldurup ilgili adrese mail gönder",
      "Diyanet üst yazısını doldur",
      "Çıktı al",
      "Kaşe / imza tamamla",
      "Tekrar taratıp sisteme yükle",
      "Tur Umre dilekçesini doldurup Fatih Bey’e gönder",
      "Diyanet kartlarını aile aile ayırıp çantala",
      "Oteller belgesini doldurup Fatih abiye gönder",
      "Gelen sigortaları sisteme yükle",
    ],
  },
  {
    name: "Seminer",
    tasks: [
      "Seminer hatırlatma mesajı hazırla",
      "WhatsApp seminer hatırlatma mesajı gönder",
      "Sözleşmelerin çıktısını al",
      "Masa örtüsü / masa bayrağı / kapı giriş bayrağı hazırla",
      "Otobüs veya kişi isim listesinin çıktısını al",
      "Slayt için PC hazırla",
    ],
  },
  {
    name: "WhatsApp",
    tasks: [
      "WhatsApp grubu oluştur",
      "Telefona numaraları kaydet",
      "WhatsApp mesajlarını hazırla / gönder",
    ],
  },
  {
    name: "Diğer Hazırlıklar",
    tasks: [
      "Pasaportlara sticker yapıştır",
      "Kulaklıkları çantala",
      "Pasaport için sonraki gruba mesaj at",
      "İngilizce programı hazırla",
      "Türkçe programı hazırla",
      "Odalamaları yap",
      "Otobüs yerleşimini yap",
      "Uçak bileti işlemlerini tamamla",
      "Dosyaları hazırla",
    ],
  },
  {
    name: "1 Gün Kala",
    tasks: [
      "Otobüs listesini WhatsApp grubunda paylaş",
      "Buluşma hatırlatma mesajı gönder",
    ],
  },
];

export type TourSeed = { id: string; title: string; range: string; people: number; status: string; progress: number; accent: string };
export const SEED_TOURS: readonly TourSeed[] = [
  { id: "p1", title: "1–4 Eylül Programı", range: "1–4 EYL", people: 38, status: "Hazırlanıyor", progress: 41, accent: "violet" },
  { id: "p2", title: "1–4 Ekim Programı", range: "1–4 EKİ", people: 24, status: "Planlandı", progress: 22, accent: "blue" },
  { id: "p3", title: "14–18 Aralık Umre", range: "14–18 ARA", people: 42, status: "Taslak", progress: 12, accent: "sand" },
];
