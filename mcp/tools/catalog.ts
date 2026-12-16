// Fixed vocabularies of the synced workspace that the MCP tools read and write.

// Built-in personal list items. Exact copy of personalLists in app/page.tsx (native:
// lib/domain/personal/web_defaults.dart): ids are personal-<list>-<index>, added items continue after them.
// tests/mcp.test.mjs fails if this drifts from page.tsx.
export const PERSONAL_LISTS = ['todo', 'buy', 'visit'] as const;
export type PersonalList = (typeof PERSONAL_LISTS)[number];
export const PERSONAL_LABELS: Record<PersonalList, string> = { todo: 'Yapılacaklar', buy: 'Alınacaklar', visit: 'Gezilecekler' };
export const PERSONAL_DEFAULTS: Record<PersonalList, readonly string[]> = {
  todo: [
    "Tüm mevcut projelerimi tek sisteme geçir",
    "Masaüstü bilgisayarın uygulamalar menüsünü düzenle",
    "Masaüstü bilgisayarda yer aç",
    "Masaüstü bilgisayardaki fotoğrafları düzenle",
    "Masaüstü bilgisayardaki uygulama listesini düzenle",
    "Spor programımı düzenle",
    "Instagram'da kaydettiğim GitHub projesini incele",
    "Özelleştirmeyle ilgili proje fikirleri araştır",
    "GPT ile sevdiğim şeylerden proje fikirleri üret",
  ],
  buy: [
    "Güneş gözlüğü",
    "Monitör kolu",
    "Yeşil pamuklu gömlek",
    "Casio B185D saat",
    "Keten pantolon",
    "Sarı / ahşap masa lambası",
    "Ahşap bardak altlığı",
    "Siyah mousepad",
    "Sağlam ahşap monitör üstü raf",
    "Siyah bardak",
    "Siyah mouse",
    "Yapay bitki",
    "Cam bardak",
    "Bisiklet kaskı",
    "Bisiklet gözlüğü",
    "Ön ışık",
    "Arka ışık",
    "Matara",
    "Matara yuvası",
    "Telefon tutacağı",
    "Bisiklet ek çantası",
    "Çanta için pompa",
    "Yama seti",
    "İç lastik",
    "Levye",
    "Temel bisiklet ekipmanları",
  ],
  visit: [
    "Dunluce Castle",
  ],
};

// Notes: kinds of the native app (lib/domain/notes/note_model.dart) and their colour.
export const NOTE_KINDS = ['quick', 'idea', 'claude', 'journal', 'reference', 'qiblatayn'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_KIND_LABELS: Record<NoteKind, string> = { quick: 'Hızlı', idea: 'Fikir', claude: "Claude'a sorulacak", journal: 'Günlük', reference: 'Referans', qiblatayn: 'Kıbleteyn' };
export const noteTone = (kind: NoteKind) => kind === 'idea' ? 'blue' : kind === 'reference' ? 'sand' : kind === 'qiblatayn' ? 'sage' : kind === 'claude' ? 'coral' : 'violet';

// Gün Rotası (lib/domain/day_route/day_route_model.dart): cards and prayers of a route day.
export const CARD_LABELS: Record<string, string> = {
  niyet: 'Niyet', sport: 'Spor', quran: 'Kur’an / Siyer', odak: 'Derin odak', zikir: 'Zikir', pocket: 'Kısa mola', sadaka: 'Gizli sadaka',
  cevre: 'Çevre', gelir: 'Birikim', english: 'İngilizce', diction: 'Diksiyon', project: 'Proje', kurulum: 'Kurulum', research: 'Araştırma',
  muhasebe: 'Muhasebe', book: 'Kitap',
};
export const PRAYER_SLOTS = ['Sabah', 'Öğle', 'İkindi', 'Akşam', 'Yatsı'] as const;

// Temeller (lib/domain/day_route/foundations_model.dart). `auto` habits are read from Gün Rotası and
// cannot be ticked by hand; the others are the evening Muhasebe ticks under foundations.days.
export type Habit = { id: string; title: string; auto?: string };
export const HABITS: readonly Habit[] = [
  { id: 'namaz', title: 'Namaz omurgası', auto: 'namaz' },
  { id: 'kuran', title: 'Kur’an ve Siyer', auto: 'quran' },
  { id: 'dil', title: 'Dil kontrolü' },
  { id: 'tevekkul', title: 'Tevekkül, sekinet' },
  { id: 'sadaka', title: 'Gizli iyilik, sadaka', auto: 'sadaka' },
  { id: 'spor', title: 'Sabah sporu', auto: 'sport' },
  { id: 'beslenme', title: 'Temiz beslenme' },
  { id: 'uyku', title: 'Uyku düzeni', auto: 'sleep' },
  { id: 'durus', title: 'Duruş, beden dili' },
  { id: 'diksiyon', title: 'Göz teması, ses', auto: 'diction' },
  { id: 'ekran', title: 'Ekran ve dopamin' },
  { id: 'odak', title: 'Derin odak', auto: 'odak' },
  { id: 'taniklik', title: 'Tanıklık, soğukkanlılık' },
  { id: 'soz', title: 'Sözünün eri' },
  { id: 'ingilizce', title: 'İngilizce B2, bilim', auto: 'english' },
  { id: 'gelir', title: 'Ek gelir, yatırım', auto: 'gelir' },
  { id: 'cevre', title: 'Çevre ve sınırlar', auto: 'cevre' },
];
export const MANUAL_HABITS = HABITS.filter(habit => !habit.auto);
export const FOUNDATIONS_KEEP_DAYS = 400;

// ---------------------------------------------------------------- route day

const DAY_START_HOUR = 4;
const istanbulDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The route day [now] belongs to, in Istanbul time; a day starts at 04:00 (00:30 is still the evening before). */
export const routeDayKey = (now: Date) => istanbulDate.format(new Date(now.getTime() - DAY_START_HOUR * 3_600_000));

export function parseDayKey(key: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === key ? date : null;
}
export const shiftDay = (key: string, days: number) => new Date(parseDayKey(key)!.getTime() + days * 86_400_000).toISOString().slice(0, 10);
const DAY_NAMES = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
export const dayName = (key: string) => DAY_NAMES[parseDayKey(key)!.getUTCDay()];
