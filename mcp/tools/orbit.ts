import { mutateState, readState } from '../state';
import {
  CARD_LABELS, FOUNDATIONS_KEEP_DAYS, HABITS, MANUAL_HABITS, NOTE_KINDS, NOTE_KIND_LABELS, PERSONAL_DEFAULTS, PERSONAL_LABELS, PERSONAL_LISTS, PRAYER_SLOTS,
  dayName, noteTone, parseDayKey, routeDayKey, shiftDay, type Habit, type NoteKind, type PersonalList,
} from './catalog';
import { ToolError, choice, flag, integer, record, recordIn, text, type Json, type ToolDef } from './types';

// Personal OS tools: personal lists, notes, Gün Rotası and Temeller. All logic mirrors the apps
// (web app/page.tsx, native lib/domain/...) so items written here look exactly like ones added there.

const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
const lower = (value: string) => value.toLocaleLowerCase('tr').trim();

// ---------------------------------------------------------------- personal lists

type PersonalItem = { id: string; index: number; list: PersonalList; title: string; note: string; important: boolean; done: boolean };

function customs(state: Json, list: PersonalList): unknown[] {
  const value = record(state.customPersonal)[list];
  return Array.isArray(value) ? value : [];
}

/** Same order and filtering as personalItemsFrom (web) / Personal.items (native). */
function personalItems(state: Json, list: PersonalList): PersonalItem[] {
  const source = [...PERSONAL_DEFAULTS[list], ...customs(state, list).map(entry => typeof entry === 'string' ? entry : String(entry ?? ''))];
  const details = record(state.personalItemDetails);
  const removed = new Set(strings(state.personalRemovedItems));
  const positions = new Map(strings(record(state.personalOrder)[list]).map((id, index) => [id, index]));
  const completed = record(state.completed);
  return source.flatMap((original, index) => {
    const id = `personal-${list}-${index}`;
    if (removed.has(id)) return [];
    const detail = record(details[id]);
    const title = typeof detail.title === 'string' && detail.title.trim() ? detail.title.trim() : original;
    return [{ id, index, list, title, note: typeof detail.note === 'string' ? detail.note : '', important: detail.priority === 'important', done: completed[id] === true }];
  }).sort((a, b) => (positions.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (positions.get(b.id) ?? Number.MAX_SAFE_INTEGER) || a.index - b.index);
}

const itemLine = (item: PersonalItem) => `- ${item.done ? '[x]' : '[ ]'} ${item.title}${item.important ? ' (önemli)' : ''} · ${item.id}${item.note ? `\n    ${clip(item.note.replace(/\s+/g, ' '), 160)}` : ''}`;

/** Personal.add (native) / addPersonalItem (web), plus source: 'claude'. Returns the new id. */
function addPersonal(draft: Json, list: PersonalList, title: string, note: string, important: boolean) {
  const customPersonal = recordIn(draft, 'customPersonal');
  const current = Array.isArray(customPersonal[list]) ? [...customPersonal[list] as unknown[]] : [];
  const id = `personal-${list}-${PERSONAL_DEFAULTS[list].length + current.length}`;
  const visible = personalItems(draft, list).map(item => item.id);
  customPersonal[list] = [...current, title];
  recordIn(draft, 'personalItemDetails')[id] = {
    title, note, priority: important ? 'important' : 'normal',
    ...(list === 'buy' ? { price: '', link: '' } : {}), ...(list === 'visit' ? { locationUrl: '' } : {}),
    source: 'claude',
  };
  recordIn(draft, 'personalOrder')[list] = [id, ...visible.filter(entry => entry !== id)];
  draft.personalRemovedItems = strings(draft.personalRemovedItems).filter(entry => entry !== id);
  delete recordIn(draft, 'completed')[id];
  return id;
}

// ---------------------------------------------------------------- notes

type Note = { id: string; title: string; body: string; date: string; kind: string; context: string };
function notesOf(state: Json): Note[] {
  return (Array.isArray(state.notes) ? state.notes : []).flatMap(entry => {
    const note = record(entry);
    if (typeof note.id !== 'string') return [];
    const str = (key: string) => typeof note[key] === 'string' ? note[key] as string : '';
    return [{ id: note.id, title: str('title'), body: str('body'), date: str('date'), kind: str('kind') || 'quick', context: str('context') }];
  });
}
const kindLabel = (kind: string) => NOTE_KIND_LABELS[kind as NoteKind] ?? kind;

// ---------------------------------------------------------------- day route / foundations

const dayOf = (state: Json, key: string) => record(record(record(state.dayRoute).days)[key]);
const cardState = (day: Json, id: string) => { const value = record(day.cards)[id]; return value === 'full' || value === 'mini' || value === 'skip' ? value : null; };
const cardPlayed = (day: Json, id: string) => ['full', 'mini'].includes(cardState(day, id) ?? '');
const prayersDone = (day: Json) => strings(day.prayers).filter(slot => (PRAYER_SLOTS as readonly string[]).includes(slot));
const tickedOn = (state: Json, key: string) => new Set(strings(record(record(state.foundations).days)[key]));

/** "HH:MM" -> minutes, or null (native parseHm). */
function parseHm(value: unknown) {
  const match = typeof value === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}
/**
 * Native daySatisfies(sleep): the night after route day [key] was in time if bed (from the next
 * morning's sleep log, else the "going to bed" mark) is at 00:00 at the latest. null = not known yet.
 */
function sleptInTime(state: Json, key: string): boolean | null {
  const log = record(record(record(state.dayRoute).sleep)[shiftDay(key, 1)]);
  const bed = parseHm(log.bed) ?? parseHm(dayOf(state, key).bedAt);
  if (bed === null) return null;
  return (bed < 18 * 60 ? bed + 1440 : bed) <= 24 * 60;
}

/** Today's state of an automatic habit, as Gün Rotası computes it (null = not known yet). */
function autoHabitDone(state: Json, key: string, day: Json, ticked: Set<string>, habit: Habit): boolean | null {
  switch (habit.auto) {
    case 'namaz': return prayersDone(day).length === PRAYER_SLOTS.length;
    case 'sleep': return sleptInTime(state, key);
    // A game before the English card breaks it for the day (native daySatisfies(english)).
    case 'english': return cardPlayed(day, 'english') && day.funBroke !== true;
    case 'odak': return cardPlayed(day, 'odak') || cardPlayed(day, 'project') || ticked.has(habit.id);
    default: return cardPlayed(day, habit.auto!) || ticked.has(habit.id);
  }
}

const manualHabitList = () => MANUAL_HABITS.map(habit => `${habit.id} (${habit.title})`).join(', ');

// ---------------------------------------------------------------- tools

const listSchema = { type: 'string', enum: [...PERSONAL_LISTS], description: 'todo = Yapılacaklar, buy = Alınacaklar, visit = Gezilecekler.' };

export const orbitTools: ToolDef[] = [
  {
    name: 'orbit_bugun',
    title: 'Orbit: bugün',
    description: 'Bugünün özeti (Europe/Istanbul, gün 04:00’te başlar): Gün Rotası kartları, namazlar, "hayat oldu" notu, bu sabahki uyku kaydı, Temeller alışkanlıkları, açık yapılacaklar ve son 10 not.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, { db, now }) {
      const { state } = await readState(db);
      const key = routeDayKey(now);
      const day = dayOf(state, key);
      const lines = [`Bugün: ${key} ${dayName(key)} (gün 04:00’te başlar)`];
      const life = typeof day.life === 'string' && day.life ? day.life : null;
      if (life) lines.push(`Hayat oldu: ${life}`);
      const cards = Object.keys(record(day.cards)).filter(id => cardState(day, id));
      lines.push(cards.length ? `Gün kartları: ${cards.map(id => `${CARD_LABELS[id] ?? id} ${({ full: 'tam', mini: 'mini', skip: 'atlandı' })[cardState(day, id)!]}`).join(', ')}` : 'Gün kartları: henüz işaretlenen yok.');
      const prayers = prayersDone(day);
      lines.push(`Namaz: ${prayers.length}/${PRAYER_SLOTS.length}${prayers.length ? ` (${prayers.join(', ')})` : ''}`);
      const sleep = record(record(record(state.dayRoute).sleep)[key]);
      const sleepParts = [['bed', 'yatış'], ['wake', 'kalkış'], ['q', 'kalite'], ['pages', 'sayfa']].flatMap(([field, label]) => typeof sleep[field] === 'string' || typeof sleep[field] === 'number' ? [`${label} ${sleep[field]}`] : []);
      lines.push(sleepParts.length ? `Uyku (bu sabah): ${sleepParts.join(', ')}` : 'Uyku (bu sabah): kayıt yok.');
      if (typeof day.bedAt === 'string') lines.push(`Bu gece yatışa geçiş: ${day.bedAt}`);
      const ticked = tickedOn(state, key);
      lines.push('', 'Temeller, elle işaretlenenler (aliskanlik_isaretle ile değişir):');
      for (const habit of MANUAL_HABITS) lines.push(`- ${ticked.has(habit.id) ? '[x]' : '[ ]'} ${habit.title} · ${habit.id}`);
      lines.push('Temeller, Gün kartlarından otomatik:');
      for (const habit of HABITS.filter(entry => entry.auto)) {
        const done = autoHabitDone(state, key, day, ticked, habit);
        lines.push(`- ${done === null ? '[?]' : done ? '[x]' : '[ ]'} ${habit.title}${done === null ? ' (bu gecenin yatış saati henüz yok)' : ''}`);
      }
      const open = personalItems(state, 'todo').filter(item => !item.done);
      lines.push('', `Açık yapılacaklar (${open.length}):`, ...(open.length ? open.slice(0, 20).map(itemLine) : ['- yok']));
      if (open.length > 20) lines.push(`… ve ${open.length - 20} tane daha (yapilacaklari_listele).`);
      const notes = notesOf(state).slice(0, 10);
      lines.push('', 'Son notlar:', ...(notes.length ? notes.map(note => `- [${kindLabel(note.kind)}] ${note.title || '(başlıksız)'} · ${note.date} · ${note.id}`) : ['- yok']));
      return lines.join('\n');
    },
  },
  {
    name: 'yapilacaklari_listele',
    title: 'Orbit: listeyi göster',
    description: 'Kişisel listelerden birini uygulamadaki sırasıyla gösterir: todo (Yapılacaklar), buy (Alınacaklar) ya da visit (Gezilecekler). Her satırda id vardır; yapilacak_tamamla bu id ile çalışır.',
    inputSchema: { type: 'object', properties: { liste: listSchema }, required: ['liste'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { db }) {
      const list = choice(args, 'liste', PERSONAL_LISTS, undefined, 'liste');
      if (!list) throw new ToolError('liste gerekli: todo, buy ya da visit.');
      const items = personalItems((await readState(db)).state, list);
      const open = items.filter(item => !item.done);
      const done = items.filter(item => item.done);
      return [`${PERSONAL_LABELS[list]}: ${open.length} açık, ${done.length} tamamlandı.`, ...open.map(itemLine), ...(done.length ? ['Tamamlananlar:', ...done.map(itemLine)] : [])].join('\n');
    },
  },
  {
    name: 'yapilacak_ekle',
    title: 'Orbit: listeye ekle',
    description: 'Kişisel listeye yeni kayıt ekler ve listenin en üstüne koyar (uygulamadaki "ekle" ile aynı). Varsayılan liste todo (Yapılacaklar).',
    inputSchema: {
      type: 'object',
      properties: {
        baslik: { type: 'string', maxLength: 200, description: 'Kısa başlık.' },
        not: { type: 'string', maxLength: 2000, description: 'İsteğe bağlı ayrıntı.' },
        onemli: { type: 'boolean', description: 'Önemli olarak işaretle.', default: false },
        liste: { ...listSchema, default: 'todo' },
      },
      required: ['baslik'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, { db }) {
      const title = text(args, 'baslik', { required: true, max: 200, label: 'baslik' })!;
      const note = text(args, 'not', { max: 2000, label: 'not' }) ?? '';
      const important = flag(args, 'onemli', false, 'onemli');
      const list = choice(args, 'liste', PERSONAL_LISTS, 'todo', 'liste')!;
      return mutateState(db, draft => {
        const id = addPersonal(draft, list, title, note, important);
        return { text: `${PERSONAL_LABELS[list]} listesine eklendi: ${title}${important ? ' (önemli)' : ''} · ${id}` };
      });
    },
  },
  {
    name: 'yapilacak_tamamla',
    title: 'Orbit: tamamlandı işaretle',
    description: 'Kişisel listedeki bir kaydı tamamlandı (ya da tamamlanmadı) yapar. id (ör. personal-todo-12) ya da başlık ver; başlık birden çok kayda uyuyorsa hiçbir şey değişmez ve adaylar döner.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Kayıt id’si, ör. personal-todo-12.' },
        baslik: { type: 'string', maxLength: 200, description: 'id bilinmiyorsa başlık (tam ya da bir kısmı).' },
        tamamlandi: { type: 'boolean', default: true, description: 'false: tamamlanmadı olarak geri al.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const id = text(args, 'id', { max: 64, label: 'id' });
      const title = text(args, 'baslik', { max: 200, label: 'baslik' });
      const target = flag(args, 'tamamlandi', true, 'tamamlandi');
      if (!id && !title) throw new ToolError('id ya da baslik gerekli.');
      if (id && !/^personal-(todo|buy|visit)-\d+$/.test(id)) throw new ToolError('id personal-<liste>-<sayı> biçiminde olmalı (ör. personal-todo-12).');
      return mutateState(db, draft => {
        const all = PERSONAL_LISTS.flatMap(list => personalItems(draft, list));
        let item: PersonalItem | undefined;
        if (id) {
          item = all.find(entry => entry.id === id);
          if (!item) throw new ToolError(`${id} bulunamadı (silinmiş olabilir). yapilacaklari_listele ile güncel id’lere bak.`);
        } else {
          const query = lower(title!);
          const exact = all.filter(entry => lower(entry.title) === query);
          let candidates = exact.length ? exact : all.filter(entry => lower(entry.title).includes(query));
          // Prefer the items whose state would actually change (two "Matara" rows, one already done).
          const changing = candidates.filter(entry => entry.done !== target);
          if (candidates.length > 1 && changing.length === 1) candidates = changing;
          if (!candidates.length) throw new ToolError(`"${title}" başlıklı kayıt bulunamadı.`);
          if (candidates.length > 1) throw new ToolError(`"${title}" birden çok kayda uyuyor; id ile tekrar çağır:\n${candidates.slice(0, 15).map(itemLine).join('\n')}`);
          item = candidates[0];
        }
        if (item.done === target) return { text: `Zaten ${target ? 'tamamlanmış' : 'açık'}: ${item.title} · ${item.id}`, write: false };
        const completed = recordIn(draft, 'completed');
        if (target) completed[item.id] = true; else delete completed[item.id];
        return { text: `${target ? 'Tamamlandı' : 'Yeniden açıldı'}: ${item.title} · ${item.id}` };
      });
    },
  },
  {
    name: 'not_ekle',
    title: 'Orbit: not ekle',
    description: 'Notlar bölümünün en üstüne yeni not ekler. tur: quick (hızlı, varsayılan), idea (fikir), claude (Claude’a sorulacak), journal (günlük), reference (referans), qiblatayn (Kıbleteyn).',
    inputSchema: {
      type: 'object',
      properties: {
        baslik: { type: 'string', maxLength: 200 },
        icerik: { type: 'string', maxLength: 20000 },
        tur: { type: 'string', enum: [...NOTE_KINDS], default: 'quick' },
      },
      required: ['baslik', 'icerik'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, { db }) {
      const title = text(args, 'baslik', { required: true, max: 200, label: 'baslik' })!;
      const body = text(args, 'icerik', { required: true, max: 20000, label: 'icerik' })!;
      const kind = choice(args, 'tur', NOTE_KINDS, 'quick', 'tur')!;
      const id = `note-${crypto.randomUUID()}`;
      return mutateState(db, draft => {
        const note = { id, title, body, date: 'Şimdi · Claude', tone: noteTone(kind), kind, context: '', outcome: '', nextStep: '', links: [], images: [], source: 'claude' };
        draft.notes = [note, ...(Array.isArray(draft.notes) ? draft.notes : [])];
        return { text: `Not eklendi (${kindLabel(kind)}): ${title} · ${id}` };
      });
    },
  },
  {
    name: 'notlari_ara',
    title: 'Orbit: notlarda ara',
    description: 'Notlarda başlık, içerik ve bağlamda arar (büyük/küçük harf duyarsız). sorgu boşsa en yeni notları döndürür; tur ile türe göre süz.',
    inputSchema: {
      type: 'object',
      properties: {
        sorgu: { type: 'string', maxLength: 200 },
        tur: { type: 'string', enum: [...NOTE_KINDS] },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { db }) {
      const query = text(args, 'sorgu', { max: 200, label: 'sorgu' });
      const kind = choice(args, 'tur', NOTE_KINDS, undefined, 'tur');
      const limit = integer(args, 'limit', { min: 1, max: 50, fallback: 10 }, 'limit');
      const needle = query ? lower(query) : '';
      const found = notesOf((await readState(db)).state).filter(note => (!kind || note.kind === kind)
        && (!needle || lower(`${note.title}\n${note.body}\n${note.context}`).includes(needle)));
      if (!found.length) return query ? `"${query}" için not bulunamadı.` : 'Not yok.';
      return [`${found.length} not bulundu${found.length > limit ? `, ilk ${limit} tanesi` : ''}:`,
        ...found.slice(0, limit).map(note => `- [${kindLabel(note.kind)}] ${note.title || '(başlıksız)'} · ${note.date} · ${note.id}${note.body ? `\n    ${clip(note.body.replace(/\s+/g, ' '), 300)}` : ''}`)].join('\n');
    },
  },
  {
    name: 'aliskanlik_isaretle',
    title: 'Orbit: alışkanlık işaretle',
    description: `Temeller’deki elle işaretlenen bir alışkanlığı bir gün için yapıldı/yapılmadı yapar. Elle işaretlenenler: ${manualHabitList()}. Diğerleri (namaz, Kur’an, spor, uyku, diksiyon, odak, İngilizce, sadaka, gelir, çevre) Gün Rotası kartlarından otomatik gelir, buradan değişmez.`,
    inputSchema: {
      type: 'object',
      properties: {
        aliskanlik: { type: 'string', description: `Alışkanlık id’si: ${MANUAL_HABITS.map(habit => habit.id).join(', ')}.` },
        tarih: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD; boşsa bugün (İstanbul, gün 04:00’te başlar).' },
        yapildi: { type: 'boolean', default: true },
      },
      required: ['aliskanlik'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db, now }) {
      const id = text(args, 'aliskanlik', { required: true, max: 32, label: 'aliskanlik' })!;
      const habit = HABITS.find(entry => entry.id === id);
      if (!habit) throw new ToolError(`Bilinmeyen alışkanlık "${id}". Elle işaretlenenler: ${manualHabitList()}.`);
      if (habit.auto) throw new ToolError(`"${habit.title}" Gün Rotası kartlarından otomatik işaretlenir; buradan değiştirilemez. Elle işaretlenenler: ${manualHabitList()}.`);
      const today = routeDayKey(now);
      const key = text(args, 'tarih', { max: 10, label: 'tarih' }) ?? today;
      if (!parseDayKey(key)) throw new ToolError('tarih YYYY-MM-DD biçiminde geçerli bir gün olmalı.');
      if (key > today) throw new ToolError('Gelecekteki bir gün işaretlenemez.');
      if (key < shiftDay(today, -FOUNDATIONS_KEEP_DAYS)) throw new ToolError(`En fazla ${FOUNDATIONS_KEEP_DAYS} gün geriye işaretlenebilir.`);
      const done = flag(args, 'yapildi', true, 'yapildi');
      return mutateState(db, draft => {
        const foundations = recordIn(draft, 'foundations');
        foundations.v ??= 1;
        const days = recordIn(foundations, 'days');
        const current = strings(days[key]);
        if (current.includes(id) === done) return { text: `Zaten ${done ? 'işaretli' : 'işaretsiz'}: ${habit.title} (${key})`, write: false };
        // Same pruning as toggleHabit (native): drop days older than the keep window.
        const oldest = shiftDay(key, -FOUNDATIONS_KEEP_DAYS);
        for (const day of Object.keys(days)) if (day < oldest) delete days[day];
        const next = done ? [...current, id] : current.filter(entry => entry !== id);
        if (next.length) days[key] = next; else delete days[key];
        return { text: `${habit.title} ${key} için ${done ? 'yapıldı' : 'yapılmadı'} olarak işaretlendi.` };
      });
    },
  },
];
