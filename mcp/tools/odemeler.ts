import { mutateState, readState } from '../state';
import { ToolError, flag, record, text, type Json, type ToolDef } from './types';

// Kıbleteyn "Alınacak ödemeler": money owed to the user. Port of the native
// lib/domain/kibleteyn/receivables.dart: `kibleteynReceivables: [{id, title, amount, received,
// createdAt}]`. There is deliberately no delete tool.

const KEY = 'kibleteynReceivables';
const MAX_TITLE = 240;
const MAX_AMOUNT = 999_999_999;

type Receivable = { id: string; title: string; amount: number; received: boolean; createdAt: number };

const raw = (state: Json): unknown[] => Array.isArray(state[KEY]) ? state[KEY] as unknown[] : [];

/** Open ones first (newest on top), received ones after them, like the app. */
function receivables(state: Json): Receivable[] {
  const all = raw(state).flatMap(entry => {
    const item = record(entry);
    if (typeof item.id !== 'string' || typeof item.amount !== 'number') return [];
    return [{
      id: item.id, amount: item.amount, received: item.received === true,
      title: typeof item.title === 'string' ? item.title : '',
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
    }];
  }).reverse().sort((a, b) => b.createdAt - a.createdAt);
  return [...all.filter(item => !item.received), ...all.filter(item => item.received)];
}

const money = (value: number) => `${value.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} TL`;
const line = (item: Receivable) => `- ${item.received ? '[x]' : '[ ]'} ${money(item.amount)} · ${item.title} · ${item.id}`;
/** Sum of the open ones, in kuruş so there is no float drift. */
const openTotal = (items: Receivable[]) => items.filter(item => !item.received).reduce((sum, item) => sum + Math.round(item.amount * 100), 0) / 100;

export const receivableTools: ToolDef[] = [
  {
    name: 'kibleteyn_odemeleri_listele',
    title: 'Kıbleteyn: alınacak ödemeler',
    description: 'Kıbleteyn’deki "Alınacak ödemeler" listesi: her kayıtta id, tutar (TL), ne için olduğu ve alındı işareti; sonda açık toplam. Alınmayanlar üsttedir.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, { db }) {
      const items = receivables((await readState(db)).state);
      const open = items.filter(item => !item.received).length;
      return [`Alınacak ödemeler (${open} açık, toplam ${money(openTotal(items))}):`, ...(items.length ? items.map(line) : ['- kayıt yok'])].join('\n');
    },
  },
  {
    name: 'kibleteyn_odeme_isaretle',
    title: 'Kıbleteyn: ödemeyi işaretle',
    description: 'Bir alınacak ödemeyi alındı (ya da alindi=false ile alınmadı) yapar; uygulamadaki yuvarlakla aynıdır. id kibleteyn_odemeleri_listele çıktısındandır.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, alindi: { type: 'boolean', default: true } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 120, label: 'id' })!;
      const target = flag(args, 'alindi', true, 'alindi');
      return mutateState(db, draft => {
        const item = receivables(draft).find(entry => entry.id === id);
        if (!item) throw new ToolError(`${id} bulunamadı. kibleteyn_odemeleri_listele ile güncel id’lere bak.`);
        const label = `${money(item.amount)} · ${item.title} · ${item.id}`;
        if (item.received === target) return { text: `Zaten ${target ? 'alındı' : 'açık'}: ${label}`, write: false };
        draft[KEY] = raw(draft).map(entry => record(entry).id === id ? { ...record(entry), received: target } : entry);
        return { text: `${target ? 'Alındı' : 'Yeniden açıldı'}: ${label} (açık toplam ${money(openTotal(receivables(draft)))})` };
      });
    },
  },
  {
    name: 'kibleteyn_odeme_ekle',
    title: 'Kıbleteyn: ödeme ekle',
    description: 'Alınacak ödemeler listesine yeni kayıt ekler: tutar (TL, sayı) ve ne için olduğu.',
    inputSchema: {
      type: 'object',
      properties: { tutar: { type: 'number', description: 'TL, sıfırdan büyük.' }, ne_icin: { type: 'string', maxLength: MAX_TITLE } },
      required: ['tutar', 'ne_icin'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, { db, now }) {
      const title = text(args, 'ne_icin', { required: true, max: MAX_TITLE, label: 'ne_icin' })!;
      const value = args.tutar;
      const amount = typeof value === 'number' ? Math.round(value * 100) / 100 : Number.NaN;
      if (!(amount > 0 && amount <= MAX_AMOUNT)) throw new ToolError(`tutar 0’dan büyük, en fazla ${MAX_AMOUNT} olan bir sayı olmalı.`);
      return mutateState(db, draft => {
        const list = raw(draft);
        const ms = now.getTime();
        let id = `rc-${ms}`;
        for (let n = 1; list.some(entry => record(entry).id === id); n++) id = `rc-${ms}-${n}`;
        draft[KEY] = [...list, { id, title, amount, received: false, createdAt: ms }];
        return { text: `Ödeme eklendi: ${money(amount)} · ${title} · ${id}` };
      });
    },
  },
];
