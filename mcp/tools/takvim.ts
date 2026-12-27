import { env } from 'cloudflare:workers';
import { GoogleCalendarError, googleCalendarFetch } from '../../integrations/google-calendar/server';
import { mutateState, readState } from '../state';
import { dayName, parseDayKey, shiftDay } from './catalog';
import { ToolError, flag, integer, record, recordIn, text, type Json, type ToolDef } from './types';

// Calendar: the same `calendarEvents` map the apps edit, plus the connected Google calendar. Orbit's own
// Google copies carry the Orbit id in a private property, as app/api/google-calendar/events does.

type Entry = { id: string; date: string; time: string; duration: string; title: string; description: string; from: 'Orbit' | 'Google' };
type GoogleEvent = { id?: string; status?: string; summary?: string; description?: string; start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string }; extendedProperties?: { private?: { orbitEventId?: string } } };

const str = (value: unknown) => typeof value === 'string' ? value : '';
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
const isTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const eventsOn = (state: Json, day: string) => { const list = record(state.calendarEvents)[day]; return Array.isArray(list) ? list : []; };
const owner = () => (env as unknown as { ORBIT_AUTH_USERNAME: string }).ORBIT_AUTH_USERNAME;
const eventsPath = (calendarId: string, suffix = '') => `/calendars/${encodeURIComponent(calendarId)}/events${suffix}`;
const istanbul = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'short' });

function day(args: Json, name: string, required: boolean) {
  const value = text(args, name, { required, max: 10, label: name });
  if (value !== undefined && !parseDayKey(value)) throw new ToolError(`${name} YYYY-AA-GG biçiminde geçerli bir tarih olmalı.`);
  return value;
}

/** A Google failure must not hide or block Orbit's own calendar: it is reported next to the result. */
const googleProblem = (error: unknown) => {
  if (error instanceof GoogleCalendarError) return error.message;
  console.error('MCP calendar: Google failed', error instanceof Error ? error.message : 'unknown error');
  return 'Google Takvim hizmetine şu anda ulaşılamıyor.';
};

async function googleEntries(from: string, days: number): Promise<{ entry: Entry; orbitId: string }[]> {
  const until = shiftDay(from, days);
  const found: GoogleEvent[] = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({ timeMin: `${from}T00:00:00+03:00`, timeMax: `${until}T00:00:00+03:00`, singleEvents: 'true', orderBy: 'startTime', maxResults: '250', ...(pageToken ? { pageToken } : {}) });
    const response = await googleCalendarFetch(owner(), id => `${eventsPath(id)}?${query}`);
    if (!response.ok) throw new Error(`list ${response.status}`);
    const body = await response.json() as { items?: GoogleEvent[]; nextPageToken?: string };
    found.push(...body.items ?? []);
    pageToken = body.nextPageToken ?? '';
  } while (pageToken && found.length < 1000);
  return found.flatMap(event => {
    if (!event.id || event.status === 'cancelled') return [];
    const timed = event.start?.dateTime;
    const [date, time] = timed ? istanbul.format(new Date(timed)).split(' ') : [event.start?.date ?? '', ''];
    if (!date) return [];
    const minutes = timed && event.end?.dateTime ? Math.round((Date.parse(event.end.dateTime) - Date.parse(timed)) / 60_000) : 0;
    // An event that began before the first asked day is still running on it.
    return [{ orbitId: str(event.extendedProperties?.private?.orbitEventId), entry: { id: event.id, date: date < from ? from : date, time: date < from ? '' : time, duration: minutes ? `${minutes} dk` : '', title: event.summary ?? '(adsız)', description: event.description ?? '', from: 'Google' as const } }];
  });
}

export const calendarTools: ToolDef[] = [
  {
    name: 'takvim_listele',
    title: 'Orbit: takvim',
    description: 'Takvimdeki etkinlikler (Europe/Istanbul): Orbit takvimi ve bağlı Google Takvim birlikte, gün ve saat sırasıyla; ikisinde de olan bir kez gösterilir. Aynı günlerdeki abonelik ödemeleri de sonda listelenir. baslangic boşsa bugünden başlar.',
    inputSchema: {
      type: 'object',
      properties: {
        baslangic: { type: 'string', description: 'YYYY-AA-GG. Varsayılan bugün.' },
        gun: { type: 'integer', minimum: 1, maximum: 62, default: 7, description: 'Kaç gün gösterileceği.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { db, now }) {
      const from = day(args, 'baslangic', false) ?? istanbul.format(now).slice(0, 10);
      const days = integer(args, 'gun', { min: 1, max: 62, fallback: 7 }, 'gun');
      const { state } = await readState(db);
      const entries: Entry[] = [];
      const known = new Set<string>();
      for (const [date, list] of Object.entries(record(state.calendarEvents))) for (const raw of Array.isArray(list) ? list : []) {
        const event = record(raw);
        // Known on every day: an event moved only in Orbit must not come back from Google.
        if (str(event.id)) known.add(str(event.id));
        if (str(event.googleEventId)) known.add(str(event.googleEventId));
        if (date < from || date >= shiftDay(from, days)) continue;
        entries.push({ id: str(event.id), date, time: isTime(str(event.time)) ? str(event.time) : '', duration: /\d/.test(str(event.duration)) ? str(event.duration) : '', title: str(event.title), description: str(event.description), from: 'Orbit' });
      }
      let problem = '';
      try {
        for (const { entry, orbitId } of await googleEntries(from, days)) if (!known.has(entry.id) && !known.has(orbitId)) entries.push(entry);
      } catch (error) { problem = `\n\nUyarı: Google Takvim okunamadı, yalnız Orbit gösteriliyor. ${googleProblem(error)}`; }
      const lines = [`Takvim: ${from} tarihinden başlayarak ${days} gün`];
      if (!entries.length) lines.push('Etkinlik yok.');
      entries.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
      let shown = '';
      for (const entry of entries) {
        if (entry.date !== shown) lines.push('', `${shown = entry.date} ${dayName(entry.date)}`);
        lines.push(`- ${entry.time || 'tüm gün'} ${entry.title}${entry.time && entry.duration ? ` (${entry.duration})` : ''} · ${entry.from} · ${entry.id}${entry.description ? `\n    ${clip(entry.description.replace(/\s+/g, ' '), 200)}` : ''}`);
      }
      // Settings > subscriptions, as the native Abonelikler page keeps them.
      const list = record(state.settings).subscriptions;
      const payments = (Array.isArray(list) ? list : []).map(record)
        .filter(sub => sub.active !== false && parseDayKey(str(sub.nextDate)) && str(sub.nextDate) >= from && str(sub.nextDate) < shiftDay(from, days))
        .sort((a, b) => str(a.nextDate).localeCompare(str(b.nextDate)));
      if (payments.length) lines.push('', 'Abonelik ödemeleri:', ...payments.map(sub => `- ${str(sub.nextDate)} ${str(sub.name) || 'Abonelik'}${typeof sub.amount === 'number' ? ` · ${sub.amount} ${str(sub.currency) || 'TRY'}` : ''}`));
      return lines.join('\n') + problem;
    },
  },
  {
    name: 'takvim_ekle',
    title: 'Orbit: takvime ekle',
    description: 'Orbit takvimine etkinlik ekler ve bağlıysa Google Takvim’e kopyalar (Google kopyası bildirim çalmaz). saat boşsa tüm gün. Aynı gün, saat ve başlıkta etkinlik varsa ikincisini eklemez.',
    inputSchema: {
      type: 'object',
      properties: {
        baslik: { type: 'string', maxLength: 200 },
        tarih: { type: 'string', description: 'YYYY-AA-GG.' },
        saat: { type: 'string', description: 'SS:DD, 24 saat (Europe/Istanbul). Boşsa tüm gün.' },
        sure_dk: { type: 'integer', minimum: 15, maximum: 1440, default: 60 },
        aciklama: { type: 'string', maxLength: 4000 },
      },
      required: ['baslik', 'tarih'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const title = text(args, 'baslik', { required: true, max: 200, label: 'baslik' })!;
      const date = day(args, 'tarih', true)!;
      const time = text(args, 'saat', { max: 5, label: 'saat' }) ?? '';
      if (time && !isTime(time)) throw new ToolError('saat SS:DD biçiminde olmalı (ör. 09:30).');
      const minutes = integer(args, 'sure_dk', { min: 15, max: 1440, fallback: 60 }, 'sure_dk');
      const description = text(args, 'aciklama', { max: 4000, label: 'aciklama' }) ?? '';
      const sameTitle = title.toLocaleLowerCase('tr');
      const twin = (state: Json) => eventsOn(state, date).map(record).find(event => str(event.title).trim().toLocaleLowerCase('tr') === sameTitle && (isTime(str(event.time)) ? str(event.time) : '') === time);
      const when = `${date} ${dayName(date)} ${time || 'tüm gün'}`;
      const already = twin((await readState(db)).state);
      if (already) return `Zaten takvimde: ${title} · ${when} · ${str(already.id)}`;

      const id = `event-${crypto.randomUUID()}`;
      const start = time ? new Date(`${date}T${time}:00+03:00`) : null;
      const body = {
        summary: title, description,
        ...(start
          ? { start: { dateTime: start.toISOString(), timeZone: 'Europe/Istanbul' }, end: { dateTime: new Date(start.getTime() + minutes * 60_000).toISOString(), timeZone: 'Europe/Istanbul' } }
          : { start: { date }, end: { date: shiftDay(date, 1) } }),
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: { orbitEventId: id } },
      };
      let google: { id: string; htmlLink?: string } | null = null;
      let problem = '';
      try {
        const response = await googleCalendarFetch(owner(), calendarId => eventsPath(calendarId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error(`insert ${response.status}`);
        google = await response.json() as { id: string; htmlLink?: string };
      } catch (error) { problem = ` Google Takvim’e kopyalanamadı: ${googleProblem(error)}`; }
      const undo = async () => { if (google) await googleCalendarFetch(owner(), calendarId => eventsPath(calendarId, `/${encodeURIComponent(google!.id)}`), { method: 'DELETE' }).catch(() => undefined); };
      try {
        let added = true;
        const result = await mutateState(db, draft => {
          const other = twin(draft);
          added = !other;
          if (other) return { text: `Zaten takvimde: ${title} · ${when} · ${str(other.id)}`, write: false };
          recordIn(draft, 'calendarEvents')[date] = [...eventsOn(draft, date), {
            id, title, tone: 'violet', time: time || 'Saat yok', duration: time ? `${minutes} dk` : 'Süre yok', description, source: 'Orbit',
            ...(google ? { googleEventId: google.id, ...(google.htmlLink ? { htmlLink: google.htmlLink } : {}) } : {}),
          }];
          return { text: `Takvime eklendi: ${title} · ${when} · ${id}.${google ? ' Google Takvim’e de kopyalandı.' : problem}` };
        });
        if (!added) await undo();
        return result;
      } catch (error) { await undo(); throw error; }
    },
  },
  {
    name: 'takvim_sil',
    title: 'Orbit: takvimden sil',
    description: 'Orbit takvimindeki bir etkinliği ve Google kopyasını siler. id takvim_listele çıktısındaki Orbit kimliğidir. Yalnız kullanıcı iptal ettiğini ya da değiştiğini söylediğinde kullan; değişiklik için silip yeniden ekle.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', maxLength: 200 } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 200, label: 'id' })!;
      let googleId = '';
      const result = await mutateState(db, draft => {
        const calendar = recordIn(draft, 'calendarEvents');
        for (const [date, list] of Object.entries(calendar)) {
          const event = (Array.isArray(list) ? list : []).map(record).find(entry => entry.id === id);
          if (!event) continue;
          googleId = str(event.googleEventId);
          calendar[date] = (list as unknown[]).filter(entry => record(entry).id !== id);
          return { text: `Takvimden silindi: ${str(event.title)} · ${date}` };
        }
        throw new ToolError(`Orbit takviminde bu kimlikte etkinlik yok: ${id}. Google’a doğrudan eklenen etkinlikler buradan silinemez.`);
      });
      if (!googleId) return result;
      try {
        const response = await googleCalendarFetch(owner(), calendarId => eventsPath(calendarId, `/${encodeURIComponent(googleId)}`), { method: 'DELETE' });
        if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error(`delete ${response.status}`);
        return result;
      } catch (error) { return `${result}. Google kopyası silinemedi: ${googleProblem(error)}`; }
    },
  },
  {
    name: 'orbit_bildirimleri',
    title: 'Orbit: uygulama bildirimleri',
    description: 'Orbit uygulamasının kendi bildirimlerini (program, takvim, abonelik, özel gün, kitap saati) açar ya da kapatır; ezan ayrı ayardır, değişmez. acik verilmezse yalnız durumu söyler. Yalnız kullanıcı isterse değiştir.',
    inputSchema: { type: 'object', properties: { acik: { type: 'boolean' } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const say = (on: boolean) => `Orbit uygulamasının bildirimleri ${on ? 'açık' : 'kapalı'}.`;
      if (args.acik === undefined || args.acik === null) return say(record((await readState(db)).state.settings).notifications !== false);
      const on = flag(args, 'acik', true, 'acik');
      return mutateState(db, draft => {
        const settings = recordIn(draft, 'settings');
        if ((settings.notifications !== false) === on) return { text: say(on), write: false };
        settings.notifications = on;
        return { text: say(on) };
      });
    },
  },
];
