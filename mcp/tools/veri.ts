import { HUB_CATEGORIES, matchHubCategory } from '../../app/hub/hub-model';
import { mutateState, readState } from '../state';
import { NOTE_KINDS, noteTone, type NoteKind } from './catalog';
import { ToolError, choice, integer, text, type Json, type ToolDef } from './types';

// Generic access to every section: all app content lives in the one synced state tree (passwords,
// sessions and Google/ProFitness credentials live in other tables and are not reachable from here).
// A path is a list of keys; items of a list are addressed by their `id`.

const SECTIONS: Record<string, string> = {
  notes: 'Notlar (tam içerik, bağlantı ve görsel adresleri)',
  hubLinks: 'Hub: kaydedilen bağlantılar',
  completed: 'Tüm listelerin tamamlandı işaretleri (kayıt id’si → true)',
  customPersonal: 'Kişisel listelere eklenenler (okuma: yapilacaklari_listele)',
  personalItemDetails: 'Kişisel kayıt ayrıntıları: title, note, price, link, locationUrl, priority',
  personalSubtasks: 'Kişisel kayıtların alt görevleri (kayıt id’si → [{id,title}])',
  personalOrder: 'Kişisel liste sıralaması',
  personalRemovedItems: 'Silinmiş kişisel kayıt id’leri',
  customDepartmentTasks: 'Kıbleteyn departmanlarına eklenen görevler',
  departmentTaskEdits: 'Kıbleteyn departman görev başlığı düzeltmeleri',
  departmentRemovedTasks: 'Kıbleteyn silinen departman görevleri',
  customPrograms: 'Sonradan eklenen turlar [{id,title,range,people,status,progress,accent}]',
  programEdits: 'Hazır turlarda yapılan düzenlemeler (tur id → alanlar)',
  removedProgramIds: 'Silinmiş turlar',
  programExtraTasks: 'Tur hazırlığına eklenen görevler',
  programTaskEdits: 'Tur görevi başlık düzeltmeleri',
  programRemovedTasks: 'Silinen tur görevleri',
  kibleteynReceivables: 'Kıbleteyn alınacak ödemeler',
  customProjects: 'Sonradan eklenen projeler [{id,title,stage,progress,color,due,tags,tasks,cover}]',
  projectEdits: 'Proje başlık/tarih/etiket düzenlemeleri (proje id → alanlar)',
  projectStages: 'Proje aşaması (proje id → sayı)',
  projectLifecycles: 'Proje durumu (proje id → durum)',
  deletedProjects: 'Silinmiş projeler',
  projectWorkspaces: 'Proje çalışma alanı: description, notes, links, diagrams, planning (proje id → nesne)',
  projectTaskDetails: 'Proje görev notu ve fotoğrafları (görev id → {note,photos})',
  projectSubtasks: 'Proje alt görevleri ("<proje>:<sıra>" → [{id,title}])',
  projectExtraTasks: 'Projelere eklenen görevler',
  projectRemovedTasks: 'Silinen proje görevleri',
  projectCreationDraft: 'Yarım kalmış yeni proje taslağı',
  program: 'Haftalık program: template (bloklar, adımlar), weeks (yapılanlar), profile',
  dayRoute: 'Gün Rotası: days (gün → cards, prayers, life…), sleep',
  foundations: 'Temeller alışkanlıkları (days: gün → alışkanlık id’leri)',
  calendarEvents: 'Uygulama takvimi (YYYY-MM-DD → [{id,title,tone,time,duration,description}])',
  calendarIntegration: 'Google Takvim ayarı (gizli anahtar içermez)',
  rebuildJourney: 'Gelişim: yolculuk (fazlar, odak, deneyler, çıktılar, değerlendirmeler)',
  rebuildDeck: 'Gelişim: haftalık deste (hedefler, işaretler)',
  rebuildPractice: 'Gelişim: İngilizce kelimeleri, araştırma konuları, konuşma kayıtları',
  rebuildActivities: 'Gelişim: aktivite kayıtları',
  rebuildReviews: 'Gelişim: haftalık değerlendirmeler',
  rebuildSelections: 'Gelişim: seçimler',
  rebuildDailyChecks: 'Gelişim: günlük işaretler',
  rebuildBodyPlan: 'Gelişim: beden programı',
  customRebuildTasks: 'Gelişim: eklenen görevler',
  researchIdeas: 'Araştırma fikirleri',
  archive: 'Arşiv',
  restoredArchiveIds: 'Arşivden geri alınanlar',
  notificationReadIds: 'Okunan bildirimler',
  notificationDismissedIds: 'Kapatılan bildirimler',
  profile: 'Profil (ad, çalışma alanı adı)',
  settings: 'Uygulama ayarları',
  mobileNav: 'Alt menü sekmeleri',
};

// Lists whose completion marks are keyed by POSITION: a raw write would move ticks onto other tasks.
const POSITIONAL: Record<string, string> = {
  customPersonal: 'yapilacak_ekle (düzenleme: personalItemDetails, silme: orbit_veri_sil ["personalItems", id])',
  customDepartmentTasks: 'kibleteyn_gorev_ekle / kibleteyn_gorev_duzenle / kibleteyn_gorev_sil',
  departmentRemovedTasks: 'kibleteyn_gorev_sil',
  programExtraTasks: 'kibleteyn_gorev_ekle / kibleteyn_gorev_duzenle / kibleteyn_gorev_sil',
  programRemovedTasks: 'kibleteyn_gorev_sil',
  projectExtraTasks: 'proje_gorev_ekle / proje_gorev_duzenle / proje_gorev_sil',
  projectRemovedTasks: 'proje_gorev_sil',
};
// Writing to these hides a record, i.e. deletes it: only through orbit_veri_sil.
const SOFT_DELETE: Record<string, string> = { personalItems: 'personalRemovedItems', tours: 'removedProgramIds', projects: 'deletedProjects' };

const MAX_OUTPUT = 40_000;
const BLOCKED = new Set(['__proto__', 'constructor', 'prototype']);
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const has = (object: Json, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const kindOf = (value: unknown) => Array.isArray(value) ? 'liste' : value === null ? 'boş' : isRecord(value) ? 'nesne' : typeof value === 'string' ? 'metin' : typeof value === 'number' ? 'sayı' : 'evet/hayır';
const isEmpty = (value: unknown) => value === null || value === undefined || (Array.isArray(value) && !value.length) || (isRecord(value) && !Object.keys(value).length);

function readPath(args: Json, required: boolean): string[] {
  const value = args.yol;
  if (value === undefined || value === null) { if (required) throw new ToolError('yol gerekli.'); return []; }
  if (!Array.isArray(value) || value.length > 12 || !value.every(entry => typeof entry === 'string' && entry !== '' && !BLOCKED.has(entry))) throw new ToolError('yol, boş olmayan metinlerden oluşan bir liste olmalı (ör. ["notes","note-…"]).');
  if (required && !value.length) throw new ToolError('yol boş olamaz.');
  return value as string[];
}

function indexIn(list: unknown[], segment: string) {
  const byId = list.findIndex(entry => isRecord(entry) && entry.id === segment);
  if (byId >= 0) return byId;
  return /^\d+$/.test(segment) && Number(segment) < list.length && !list.some(entry => isRecord(entry) && typeof entry.id === 'string') ? Number(segment) : -1;
}

function child(node: unknown, segment: string): unknown {
  if (Array.isArray(node)) { const index = indexIn(node, segment); return index < 0 ? undefined : node[index]; }
  return isRecord(node) && has(node, segment) ? node[segment] : undefined;
}

const getAt = (state: Json, path: string[]) => path.reduce<unknown>(child, state);

/** The container of the last segment; missing objects on the way are created when [create] is set. */
function parentAt(state: Json, path: string[], create: boolean): Json | unknown[] {
  let node: Json | unknown[] = state;
  for (let i = 0; i < path.length - 1; i++) {
    let next = child(node, path[i]);
    if (next === undefined && create && isRecord(node)) next = node[path[i]] = {};
    if (!Array.isArray(next) && !isRecord(next)) throw new ToolError(`Yol bulunamadı: ${path.slice(0, i + 1).join(' / ')}. orbit_veri_oku ile bak.`);
    node = next;
  }
  return node;
}

function parseValue(args: Json): unknown {
  const raw = args.deger_json;
  if (typeof raw !== 'string' || !raw) throw new ToolError('deger_json gerekli (JSON metni; düz yazı için "\\"metin\\"").');
  try {
    return JSON.parse(raw, (key, value) => { if (BLOCKED.has(key)) throw new ToolError('İzin verilmeyen alan adı.'); return value; });
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError('deger_json geçerli JSON değil.');
  }
}

/** An existing value keeps its type, and a filled list or object is never replaced wholesale. */
function guardReplace(path: string[], current: unknown, next: unknown) {
  if (current === undefined || current === null || next === null) {
    if (next === null && !isEmpty(current) && typeof current === 'object') throw new ToolError('Dolu bir liste ya da nesne boşaltılamaz; kayıtları tek tek orbit_veri_sil ile sil.');
    return;
  }
  if (kindOf(current) !== kindOf(next)) throw new ToolError(`${path.join(' / ')} bir ${kindOf(current)}; ${kindOf(next)} yazılamaz.`);
  if (typeof current !== 'object' || isEmpty(current)) return;
  if (Array.isArray(current) && Array.isArray(next) && current.every(entry => typeof entry === 'string')) {
    const sorted = (list: unknown[]) => JSON.stringify([...list].sort());
    if (path[0] === 'mobileNav' || sorted(current) === sorted(next)) return;
  }
  throw new ToolError(`${path.join(' / ')} dolu; tamamının üzerine yazılamaz. birlestir, ekle ya da daha derin bir yol kullan.`);
}

/** New entries of the main lists get the fields the apps expect. */
function completeEntry(top: string, depth: number, entry: Json, now: Date): Json {
  const str = (key: string, fallback = '') => typeof entry[key] === 'string' ? entry[key] as string : fallback;
  const list = (key: string) => Array.isArray(entry[key]) ? entry[key] : [];
  if (top === 'notes' && depth === 1) {
    const kind = str('kind', 'quick') as NoteKind;
    if (!(NOTE_KINDS as readonly string[]).includes(kind)) throw new ToolError(`kind şunlardan biri olmalı: ${NOTE_KINDS.join(', ')}.`);
    return { title: '', body: '', date: 'Şimdi · Claude', tone: noteTone(kind), context: '', outcome: '', nextStep: '', source: 'claude', ...entry, id: str('id') || `note-${crypto.randomUUID()}`, kind, links: list('links'), images: list('images') };
  }
  if (top === 'hubLinks' && depth === 1) {
    const url = str('url');
    let host = '';
    try { const parsed = new URL(url); if (['http:', 'https:'].includes(parsed.protocol)) host = parsed.hostname.replace(/^www\./, ''); } catch { /* handled below */ }
    if (!host) throw new ToolError('Hub bağlantısı için http(s) url gerekli.');
    const platform = /(^|\.)(youtube\.com|youtu\.be)$/.test(host) ? 'youtube' : /(^|\.)(x\.com|twitter\.com)$/.test(host) ? 'twitter' : host === 'github.com' ? 'github' : host === 'instagram.com' ? 'instagram' : 'web';
    const mainCategory = matchHubCategory(entry.mainCategory);
    return { platform, summary: '', addedBy: 'claude', createdAt: now.toISOString(), ...entry, id: str('id') || `hub-${crypto.randomUUID()}`, title: str('title') || host, mainCategory, categories: list('categories').length ? list('categories') : [mainCategory], embedded: list('embedded'), images: list('images') };
  }
  return { ...entry, id: str('id') || `${top}-${crypto.randomUUID()}` };
}

function filtered(value: unknown, needle: string): [string, unknown][] | null {
  if (!Array.isArray(value) && !isRecord(value)) return null;
  const entries = Object.entries(value);
  return needle ? entries.filter(([key, entry]) => `${key} ${JSON.stringify(entry)}`.toLocaleLowerCase('tr').includes(needle)) : entries;
}

const pathSchema = { type: 'array', items: { type: 'string' }, maxItems: 12, description: 'Anahtar yolu. Listelerdeki kayıtlar id ile adreslenir, ör. ["notes","note-…","body"] ya da ["dayRoute","days","2026-01-31","prayers"].' };
const write = (destructive: boolean) => ({ readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: false });

export const dataTools: ToolDef[] = [
  {
    name: 'orbit_veri_bolumleri',
    title: 'Orbit: tüm bölümler',
    description: 'Uygulamadaki bütün veri bölümlerini (Hub, notlar, projeler, turlar, program, gelişim, takvim, ayarlar…) kayıt sayılarıyla listeler. İçerik için orbit_veri_oku.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, { db }) {
      const { state } = await readState(db);
      const keys = [...new Set([...Object.keys(SECTIONS), ...Object.keys(state)])];
      return keys.map(key => {
        const value = state[key];
        const size = value === undefined ? 'henüz veri yok' : Array.isArray(value) ? `liste, ${value.length}` : isRecord(value) ? `nesne, ${Object.keys(value).length} alan` : kindOf(value);
        return `- ${key} (${size}): ${SECTIONS[key] ?? 'uygulama verisi'}`;
      }).join('\n');
    },
  },
  {
    name: 'orbit_veri_oku',
    title: 'Orbit: veri oku',
    description: 'Herhangi bir bölümü ya da kaydı tam içeriğiyle JSON olarak okur. Büyük listelerde ara (metin süzme), atla ve limit kullan. Bölümler: orbit_veri_bolumleri.',
    inputSchema: {
      type: 'object',
      properties: { yol: pathSchema, ara: { type: 'string', maxLength: 200 }, atla: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
      required: ['yol'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { db }) {
      const path = readPath(args, true);
      const needle = (text(args, 'ara', { max: 200, label: 'ara' }) ?? '').toLocaleLowerCase('tr');
      const skip = integer(args, 'atla', { min: 0, max: 100_000, fallback: 0 }, 'atla');
      const limit = integer(args, 'limit', { min: 1, max: 200, fallback: 50 }, 'limit');
      const value = getAt((await readState(db)).state, path);
      if (value === undefined) return `${path.join(' / ')}: veri yok.`;
      const entries = filtered(value, needle);
      if (!entries) return JSON.stringify(value);
      const lines: string[] = [];
      let used = 0;
      for (const [key, entry] of entries.slice(skip, skip + limit)) {
        const line = Array.isArray(value) ? JSON.stringify(entry) : `${JSON.stringify(key)}: ${JSON.stringify(entry)}`;
        if (lines.length && used + line.length > MAX_OUTPUT) break;
        lines.push(line.length > MAX_OUTPUT ? `${line.slice(0, MAX_OUTPUT)}… (kesildi; daha derin bir yol ver)` : line);
        used += line.length;
      }
      const end = skip + lines.length;
      return [`${path.join(' / ')} (${kindOf(value)}): ${entries.length} kayıt, gösterilen ${lines.length ? `${skip + 1}-${end}` : 'yok'}${end < entries.length ? `; devamı için atla=${end}` : ''}`, ...lines].join('\n');
    },
  },
  {
    name: 'orbit_veri_yaz',
    title: 'Orbit: veri ekle/düzenle',
    description: `Herhangi bir bölümde kayıt ekler ya da düzenler. Önce orbit_veri_oku ile mevcut kaydın şekline bak ve aynı alanları kullan. islem: ekle = yol’daki listeye deger_json’u ekler (notes, hubLinks, archive vb. en üste; diğerleri sona; id yoksa üretilir); birlestir = yol’daki nesnenin yalnızca verilen alanlarını değiştirir; ayarla = yol’daki tek değeri yazar. Dolu liste/nesnenin tamamı ezilemez. Tamamlama geri alma: ["completed"] birlestir {"<id>":false}. Hub kategorileri: ${HUB_CATEGORIES.join(', ')}. Konuma bağlı görev listeleri (Kıbleteyn, proje, kişisel ekleme) kendi araçlarıyla yazılır; silme orbit_veri_sil.`,
    inputSchema: {
      type: 'object',
      properties: { yol: pathSchema, islem: { type: 'string', enum: ['ekle', 'birlestir', 'ayarla'] }, deger_json: { type: 'string', maxLength: 200000, description: 'Yazılacak değer, JSON metni olarak.' } },
      required: ['yol', 'islem', 'deger_json'],
      additionalProperties: false,
    },
    annotations: write(false),
    async run(args, { db, now }) {
      const path = readPath(args, true);
      const op = choice(args, 'islem', ['ekle', 'birlestir', 'ayarla'] as const, undefined, 'islem');
      if (!op) throw new ToolError('islem gerekli: ekle, birlestir ya da ayarla.');
      const value = parseValue(args);
      const top = path[0];
      if (POSITIONAL[top]) throw new ToolError(`${top} buradan yazılamaz (tamamlandı işaretleri kayar). Kullan: ${POSITIONAL[top]}.`);
      if (Object.values(SOFT_DELETE).includes(top)) throw new ToolError(`${top} listesine yazmak silmektir; orbit_veri_sil kullan.`);
      if (top === 'kibleteynReceivables') throw new ToolError('Ödemeler için kibleteyn_odeme_ekle / kibleteyn_odeme_isaretle kullan.');
      return mutateState(db, draft => {
        const parent = parentAt(draft, path, true);
        const last = path[path.length - 1];
        const index = Array.isArray(parent) ? indexIn(parent, last) : -1;
        if (Array.isArray(parent) && index < 0) throw new ToolError(`Listede "${last}" id’li kayıt yok.`);
        const current = child(parent, last);
        const put = (next: unknown) => { if (Array.isArray(parent)) parent[index] = next; else parent[last] = next; };
        let result = '';
        if (op === 'ekle') {
          if (current !== undefined && !Array.isArray(current)) throw new ToolError(`${path.join(' / ')} bir liste değil.`);
          const list = [...(current as unknown[] | undefined ?? [])];
          const entry = isRecord(value) ? completeEntry(top, path.length, value, now) : value;
          if (isRecord(entry) && list.some(item => isRecord(item) && item.id === entry.id)) throw new ToolError(`Bu id zaten var: ${entry.id as string}.`);
          if (typeof entry === 'string' && list.includes(entry)) return { text: 'Zaten listede.', write: false };
          if (path.length === 1 && ['notes', 'hubLinks', 'archive', 'rebuildActivities', 'researchIdeas'].includes(top)) list.unshift(entry); else list.push(entry);
          put(list);
          result = `Eklendi: ${path.join(' / ')}${isRecord(entry) ? ` · ${entry.id as string}` : ''}`;
        } else if (op === 'birlestir') {
          if (!isRecord(value)) throw new ToolError('birlestir için deger_json bir nesne olmalı.');
          if (current !== undefined && !isRecord(current)) throw new ToolError(`${path.join(' / ')} bir nesne değil.`);
          const target: Json = { ...(current as Json | undefined ?? {}) };
          for (const [key, next] of Object.entries(value)) {
            if (path.length === 1 && key === 'id') throw new ToolError('id değiştirilemez.');
            if (key === 'id' && target.id !== undefined && next !== target.id) throw new ToolError('id değiştirilemez.');
            guardReplace([...path, key], target[key], next);
            target[key] = next;
          }
          put(target);
          result = `Güncellendi: ${path.join(' / ')} (${Object.keys(value).join(', ')})`;
        } else {
          if (last === 'id') throw new ToolError('id değiştirilemez.');
          guardReplace(path, current, value);
          put(value);
          result = `Yazıldı: ${path.join(' / ')}`;
        }
        return { text: result };
      });
    },
  },
  {
    name: 'orbit_veri_sil',
    title: 'Orbit: veri sil',
    description: 'Tek bir kaydı ya da alanı kalıcı olarak siler; kullanıcıya sormadan çağırma. yol: ["notes", id], ["hubLinks", id], ["customPrograms", id]… Metin listesinden değer çıkarmak için listeye giden yolu ve deger’i ver. Hazır kayıtları silmek için sanal yollar: ["personalItems", id] (kişisel kayıt), ["tours", id] (tur), ["projects", id] (proje). Bölümün tamamı silinemez. Görev silme: kibleteyn_gorev_sil, proje_gorev_sil.',
    inputSchema: { type: 'object', properties: { yol: pathSchema, deger: { type: 'string', maxLength: 2000 } }, required: ['yol'], additionalProperties: false },
    annotations: write(true),
    async run(args, { db }) {
      const path = readPath(args, true);
      const item = text(args, 'deger', { max: 2000, label: 'deger' });
      const top = path[0];
      if (SOFT_DELETE[top]) {
        if (path.length !== 2) throw new ToolError(`yol ["${top}", id] biçiminde olmalı.`);
        const id = path[1];
        return mutateState(db, draft => {
          const key = SOFT_DELETE[top];
          if (top === 'projects') {
            const map = isRecord(draft[key]) ? draft[key] as Json : {};
            draft[key] = { ...map, [id]: true };
          } else {
            if (top === 'personalItems' && !/^personal-(todo|buy|visit)-\d+$/.test(id)) throw new ToolError('id personal-<liste>-<sayı> biçiminde olmalı.');
            const list = Array.isArray(draft[key]) ? draft[key] as unknown[] : [];
            draft[key] = [...new Set([...list, id])];
          }
          return { text: `Silindi: ${top} / ${id} (geri almak için ${key} içinden çıkar).` };
        });
      }
      if (POSITIONAL[top]) throw new ToolError(`${top} buradan silinemez. Kullan: ${POSITIONAL[top]}.`);
      if (path.length < 2 && item === undefined) throw new ToolError('Bölümün tamamı silinemez; kayıt yolu ver.');
      return mutateState(db, draft => {
        if (item !== undefined) {
          const list = getAt(draft, path);
          if (!Array.isArray(list) || !list.includes(item)) throw new ToolError('Bu listede o değer yok.');
          list.splice(list.indexOf(item), 1);
          return { text: `Çıkarıldı: ${path.join(' / ')} · ${item}` };
        }
        const parent = parentAt(draft, path, false);
        const last = path[path.length - 1];
        if (child(parent, last) === undefined) throw new ToolError(`Yol bulunamadı: ${path.join(' / ')}.`);
        if (Array.isArray(parent)) parent.splice(indexIn(parent, last), 1); else delete parent[last];
        return { text: `Silindi: ${path.join(' / ')}` };
      });
    },
  },
  {
    name: 'orbit_fitness_ozeti',
    title: 'Orbit: fitness özeti',
    description: 'ProFitness bağlantısından gelen son antrenman özeti (salt okunur).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, { db }) {
      try {
        const row = await db.prepare(`SELECT s.payload_json, s.received_at FROM orbit_profitness_links l
          JOIN orbit_profitness_summaries s ON s.fitness_user_id = l.fitness_user_id
          WHERE l.status = 'connected' AND l.fitness_sync_entitled = 1 LIMIT 1`).first<{ payload_json: string; received_at: string }>();
        return row ? `Alındı: ${row.received_at}\n${row.payload_json}` : 'Bağlı bir fitness özeti yok.';
      } catch (error) {
        if (String(error).includes('no such table')) return 'Bağlı bir fitness özeti yok.';
        throw error;
      }
    },
  },
];
