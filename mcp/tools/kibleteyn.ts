import { mutateState, readState } from '../state';
import { DEPARTMENTS, SEED_TOURS, TOUR_CATEGORIES } from './kibleteyn-data';
import { ToolError, choice, flag, record, recordIn, text, type Json, type ToolDef } from './types';

// Kıbleteyn: operation tasks per department and tour preparation tasks. Port of the native
// lib/domain/kibleteyn/kibleteyn_model.dart (itself a port of app/page.tsx). Done marks live in
// `completed` keyed by POSITION in the visible list (dept-<dep>-<n>, program-<tour>-<cat>-<n>), so an
// added task (it goes on top) moves the marks after it.

type OpTask = { source: string; title: string; index: number; id: string; done: boolean; context: string };
type Tour = { id: string; title: string; range: string; status: string };

const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const str = (value: unknown) => typeof value === 'string' ? value : '';
const lower = (value: string) => value.toLocaleLowerCase('tr').trim();
const DEPARTMENT_IDS = DEPARTMENTS.map(department => department.id);
const CATEGORY_NAMES = TOUR_CATEGORIES.map(category => category.name);
const MAX_TITLE = 240;

// ---------------------------------------------------------------- reading

/** Visible sources: newest custom first, then the built-in ones, minus removed wordings. */
const departmentSources = (state: Json, depId: string) => {
  const def = DEPARTMENTS.find(entry => entry.id === depId)!;
  const removed = new Set(strings(record(state.departmentRemovedTasks)[depId]));
  return [...strings(record(state.customDepartmentTasks)[depId]).reverse(), ...def.tasks].filter(source => !removed.has(source));
};

function departmentTasks(state: Json, depId: string): OpTask[] {
  const def = DEPARTMENTS.find(entry => entry.id === depId)!;
  const edits = record(record(state.departmentTaskEdits)[depId]);
  const completed = record(state.completed);
  return departmentSources(state, depId).map((source, index) => ({
    source, index, id: `dept-${depId}-${index}`, done: completed[`dept-${depId}-${index}`] === true,
    title: typeof edits[source] === 'string' ? edits[source] as string : source, context: def.title,
  }));
}

function tours(state: Json): Tour[] {
  const edits = record(state.programEdits);
  const removed = new Set(strings(state.removedProgramIds));
  const all = [
    ...SEED_TOURS.map(seed => ({ ...seed, ...record(edits[seed.id]) }) as Json),
    ...(Array.isArray(state.customPrograms) ? state.customPrograms : []).map(record).filter(tour => typeof tour.id === 'string'),
  ];
  return all.filter(tour => !removed.has(tour.id as string)).map(tour => ({ id: tour.id as string, title: str(tour.title), range: str(tour.range), status: str(tour.status) }));
}

const categoryPrefix = (tourId: string, cat: number) => `program-${tourId}-${cat}-`;
const categorySources = (state: Json, tourId: string, cat: number) => {
  const def = TOUR_CATEGORIES[cat];
  const removed = new Set(strings(record(state.programRemovedTasks)[tourId]));
  return [...strings(record(record(state.programExtraTasks)[tourId])[def.name]).reverse(), ...def.tasks].filter(source => !removed.has(source));
};

function categoryTasks(state: Json, tour: Tour, cat: number): OpTask[] {
  const def = TOUR_CATEGORIES[cat];
  const edits = record(record(state.programTaskEdits)[tour.id]);
  const completed = record(state.completed);
  const prefix = categoryPrefix(tour.id, cat);
  return categorySources(state, tour.id, cat).map((source, index) => ({
    source, index, id: `${prefix}${index}`, done: completed[`${prefix}${index}`] === true,
    title: typeof edits[`${def.name}\n${source}`] === 'string' ? edits[`${def.name}\n${source}`] as string : source, context: `${tour.title} / ${def.name}`,
  }));
}

const allTasks = (state: Json) => [
  ...DEPARTMENT_IDS.flatMap(depId => departmentTasks(state, depId)),
  ...tours(state).flatMap(tour => TOUR_CATEGORIES.flatMap((_, cat) => categoryTasks(state, tour, cat))),
];

// ---------------------------------------------------------------- writing

/**
 * Moves the done marks of one list from its old positions to the new ones. The old visible list is
 * a subsequence of the new one (an add only inserts), so each old task is matched in order; with
 * [skipFirst] the new top item (the added task) is never matched to an older one with the same text.
 * For a plain add this is the web/native "+1 shift"; it also stays right when the added wording
 * un-hides a removed task further down (the web shifts those marks onto the wrong task).
 */
function remapCompleted(completed: Json, prefix: string, before: string[], after: string[], skipFirst: boolean): Json {
  const moved = new Map<number, number>();
  let k = skipFirst ? 1 : 0;
  for (let j = 0; j < before.length; j++) {
    while (k < after.length && after[k] !== before[j]) k++;
    if (k < after.length) moved.set(j, k++);
  }
  const out: Json = {};
  for (const [key, value] of Object.entries(completed)) {
    const n = key.startsWith(prefix) ? Number(key.slice(prefix.length)) : Number.NaN;
    if (!Number.isInteger(n) || n < 0) { out[key] = value; continue; }
    // Stale marks beyond the old list keep their distance from its end (web/native shift them too).
    const next = n < before.length ? moved.get(n) : n + after.length - before.length;
    if (next !== undefined) out[`${prefix}${next}`] = value;
  }
  return out;
}

function addDepartmentTask(draft: Json, depId: string, title: string) {
  const before = departmentSources(draft, depId);
  const customs = recordIn(draft, 'customDepartmentTasks');
  customs[depId] = [...strings(customs[depId]), title];
  const removed = recordIn(draft, 'departmentRemovedTasks');
  removed[depId] = strings(removed[depId]).filter(entry => entry !== title);
  draft.completed = remapCompleted(record(draft.completed), `dept-${depId}-`, before, departmentSources(draft, depId), true);
  return `dept-${depId}-0`;
}

function addTourTask(draft: Json, tourId: string, cat: number, title: string) {
  // The removed list is per tour (not per category): un-hiding a wording can move marks in every category.
  const before = TOUR_CATEGORIES.map((_, index) => categorySources(draft, tourId, index));
  const extra = recordIn(recordIn(draft, 'programExtraTasks'), tourId);
  const name = TOUR_CATEGORIES[cat].name;
  extra[name] = [...strings(extra[name]), title];
  const removed = recordIn(draft, 'programRemovedTasks');
  removed[tourId] = strings(removed[tourId]).filter(entry => entry !== title);
  let completed = record(draft.completed);
  TOUR_CATEGORIES.forEach((_, index) => { completed = remapCompleted(completed, categoryPrefix(tourId, index), before[index], categorySources(draft, tourId, index), index === cat); });
  draft.completed = completed;
  return `${categoryPrefix(tourId, cat)}0`;
}

// The visible list after a removal is a subsequence of the old one: keep each surviving mark with its task.
function compactCompleted(completed: Json, prefix: string, before: string[], after: string[]): Json {
  const moved = new Map<number, number>();
  let k = 0;
  before.forEach((source, j) => { if (k < after.length && after[k] === source) moved.set(j, k++); });
  const out: Json = {};
  for (const [key, value] of Object.entries(completed)) {
    const n = key.startsWith(prefix) ? Number(key.slice(prefix.length)) : Number.NaN;
    if (!Number.isInteger(n) || n < 0) { out[key] = value; continue; }
    const next = n < before.length ? moved.get(n) : n - (before.length - after.length);
    if (next !== undefined) out[`${prefix}${next}`] = value;
  }
  return out;
}

/** Where a task id lives: its department, or its tour and category. */
function locate(state: Json, id: string): { task: OpTask; depId?: string; tourId?: string; cat?: number } {
  for (const depId of DEPARTMENT_IDS) {
    const task = departmentTasks(state, depId).find(entry => entry.id === id);
    if (task) return { task, depId };
  }
  for (const tour of tours(state)) {
    for (let cat = 0; cat < TOUR_CATEGORIES.length; cat++) {
      const task = categoryTasks(state, tour, cat).find(entry => entry.id === id);
      if (task) return { task, tourId: tour.id, cat };
    }
  }
  throw new ToolError(`${id} bulunamadı. kibleteyn_listele ile güncel id’lere bak.`);
}

const without = (value: unknown, key: string) => Object.fromEntries(Object.entries(record(value)).filter(([name]) => name !== key));

// ---------------------------------------------------------------- tools

const line = (task: OpTask, withContext = false) => `- ${task.done ? '[x]' : '[ ]'} ${task.title}${withContext ? ` (${task.context})` : ''} · ${task.id}`;
const count = (tasks: OpTask[]) => `${tasks.filter(task => task.done).length}/${tasks.length}`;

function findTour(state: Json, value: string) {
  const all = tours(state);
  const tour = all.find(entry => entry.id === value) ?? all.find(entry => lower(entry.title) === lower(value));
  if (!tour) throw new ToolError(`Tur bulunamadı: "${value}". Turlar: ${all.map(entry => `${entry.id} (${entry.title})`).join(', ') || 'yok'}.`);
  return tour;
}

const departmentSchema = { type: 'string', enum: DEPARTMENT_IDS, description: DEPARTMENTS.map(department => `${department.id} = ${department.title}`).join(', ') };
const tourSchema = { type: 'string', description: 'Tur id’si (ör. p1) ya da tam adı; kibleteyn_listele turları gösterir.' };
const categorySchema = { type: 'string', enum: CATEGORY_NAMES, description: 'Tur hazırlık kategorisi.' };

export const kibleteynTools: ToolDef[] = [
  {
    name: 'kibleteyn_listele',
    title: 'Kıbleteyn: görevleri göster',
    description: 'Kıbleteyn operasyon ve tur hazırlık görevleri. Parametresiz: departmanların ve turların ilerleme özeti. departman: o departmanın görevleri. tur (+ isteğe bağlı kategori): turun hazırlık görevleri. Her satırda görev id’si vardır.',
    inputSchema: { type: 'object', properties: { departman: departmentSchema, tur: tourSchema, kategori: categorySchema }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { db }) {
      const depId = choice(args, 'departman', DEPARTMENT_IDS, undefined, 'departman');
      const tourName = text(args, 'tur', { max: 100, label: 'tur' });
      const category = choice(args, 'kategori', CATEGORY_NAMES, undefined, 'kategori');
      if (depId && tourName) throw new ToolError('departman ya da tur ver, ikisini birden değil.');
      if (category && !tourName) throw new ToolError('kategori yalnızca tur ile birlikte kullanılır.');
      const { state } = await readState(db);
      if (depId) {
        const def = DEPARTMENTS.find(entry => entry.id === depId)!;
        const tasks = departmentTasks(state, depId);
        return [`${def.title} (${count(tasks)} tamamlandı):`, ...(tasks.length ? tasks.map(task => line(task)) : ['- görev yok'])].join('\n');
      }
      if (tourName) {
        const tour = findTour(state, tourName);
        const lines = [`${tour.title} · ${tour.range} · ${tour.status}`];
        TOUR_CATEGORIES.forEach((def, cat) => {
          if (category && def.name !== category) return;
          const tasks = categoryTasks(state, tour, cat);
          lines.push(`${def.name} (${count(tasks)}):`, ...(tasks.length ? tasks.map(task => line(task)) : ['- görev yok']));
        });
        return lines.join('\n');
      }
      return ['Operasyon:', ...DEPARTMENTS.map(def => `- ${def.title} (${def.id}): ${count(departmentTasks(state, def.id))}`),
        'Turlar:', ...tours(state).map(tour => `- ${tour.title} (${tour.id}) · ${tour.range} · ${tour.status}: ${count(TOUR_CATEGORIES.flatMap((_, cat) => categoryTasks(state, tour, cat)))}`)].join('\n');
    },
  },
  {
    name: 'kibleteyn_gorev_ekle',
    title: 'Kıbleteyn: görev ekle',
    description: 'Kıbleteyn’e görev ekler; görev listenin en üstüne gelir (uygulamadaki gibi). Ya departman ya da tur + kategori ver.',
    inputSchema: {
      type: 'object',
      properties: { departman: departmentSchema, tur: tourSchema, kategori: categorySchema, baslik: { type: 'string', maxLength: MAX_TITLE } },
      required: ['baslik'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, { db }) {
      const title = text(args, 'baslik', { required: true, max: MAX_TITLE, label: 'baslik' })!;
      const depId = choice(args, 'departman', DEPARTMENT_IDS, undefined, 'departman');
      const tourName = text(args, 'tur', { max: 100, label: 'tur' });
      const category = choice(args, 'kategori', CATEGORY_NAMES, undefined, 'kategori');
      if (Boolean(depId) === Boolean(tourName)) throw new ToolError('Ya departman ya da tur (+ kategori) ver.');
      if (tourName && !category) throw new ToolError(`Tur görevi için kategori gerekli: ${CATEGORY_NAMES.join(', ')}.`);
      return mutateState(db, draft => {
        if (depId) {
          const id = addDepartmentTask(draft, depId, title);
          return { text: `${DEPARTMENTS.find(entry => entry.id === depId)!.title} görevi eklendi: ${title} · ${id}` };
        }
        const tour = findTour(draft, tourName!);
        const id = addTourTask(draft, tour.id, CATEGORY_NAMES.indexOf(category!), title);
        return { text: `${tour.title} / ${category} görevi eklendi: ${title} · ${id}` };
      });
    },
  },
  {
    name: 'kibleteyn_gorev_tamamla',
    title: 'Kıbleteyn: görevi tamamla',
    description: 'Kıbleteyn görevini tamamlandı (ya da tamamlanmadı) yapar. id (dept-web-3, program-p1-0-2) ya da başlık ver; başlık birden çok göreve uyuyorsa hiçbir şey değişmez ve adaylar döner. departman ya da tur ile aramayı daraltabilirsin.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        baslik: { type: 'string', maxLength: MAX_TITLE },
        departman: departmentSchema,
        tur: tourSchema,
        tamamlandi: { type: 'boolean', default: true },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const id = text(args, 'id', { max: 120, label: 'id' });
      const title = text(args, 'baslik', { max: MAX_TITLE, label: 'baslik' });
      const depId = choice(args, 'departman', DEPARTMENT_IDS, undefined, 'departman');
      const tourName = text(args, 'tur', { max: 100, label: 'tur' });
      const target = flag(args, 'tamamlandi', true, 'tamamlandi');
      if (!id && !title) throw new ToolError('id ya da baslik gerekli.');
      if (id && !/^(dept-[a-z]+-\d+|program-.+-\d+-\d+)$/.test(id)) throw new ToolError('id dept-<departman>-<sayı> ya da program-<tur>-<kategori>-<sayı> biçiminde olmalı.');
      return mutateState(db, draft => {
        let pool = allTasks(draft);
        if (depId) pool = departmentTasks(draft, depId);
        if (tourName) { const tour = findTour(draft, tourName); pool = TOUR_CATEGORIES.flatMap((_, cat) => categoryTasks(draft, tour, cat)); }
        let task: OpTask | undefined;
        if (id) {
          task = pool.find(entry => entry.id === id);
          if (!task) throw new ToolError(`${id} bulunamadı. kibleteyn_listele ile güncel id’lere bak (görev eklenince id’ler kayar).`);
        } else {
          const query = lower(title!);
          const exact = pool.filter(entry => lower(entry.title) === query);
          let candidates = exact.length ? exact : pool.filter(entry => lower(entry.title).includes(query));
          const changing = candidates.filter(entry => entry.done !== target);
          if (candidates.length > 1 && changing.length === 1) candidates = changing;
          if (!candidates.length) throw new ToolError(`"${title}" başlıklı Kıbleteyn görevi bulunamadı.`);
          if (candidates.length > 1) throw new ToolError(`"${title}" birden çok göreve uyuyor; id ile tekrar çağır:\n${candidates.slice(0, 15).map(entry => line(entry, true)).join('\n')}`);
          task = candidates[0];
        }
        if (task.done === target) return { text: `Zaten ${target ? 'tamamlanmış' : 'açık'}: ${task.title} (${task.context}) · ${task.id}`, write: false };
        const completed = recordIn(draft, 'completed');
        if (target) completed[task.id] = true; else delete completed[task.id];
        return { text: `${target ? 'Tamamlandı' : 'Yeniden açıldı'}: ${task.title} (${task.context}) · ${task.id}` };
      });
    },
  },
  {
    name: 'kibleteyn_gorev_duzenle',
    title: 'Kıbleteyn: görevi düzenle',
    description: 'Kıbleteyn görevinin başlığını değiştirir (departman ya da tur görevi). id: kibleteyn_listele çıktısındaki görev id’si.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, baslik: { type: 'string', maxLength: MAX_TITLE } }, required: ['id', 'baslik'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 120, label: 'id' })!;
      const title = text(args, 'baslik', { required: true, max: MAX_TITLE, label: 'baslik' })!;
      return mutateState(db, draft => {
        const found = locate(draft, id);
        if (found.task.title === title) return { text: `Zaten bu başlıkta: ${title} · ${id}`, write: false };
        if (found.depId) recordIn(recordIn(draft, 'departmentTaskEdits'), found.depId)[found.task.source] = title;
        else recordIn(recordIn(draft, 'programTaskEdits'), found.tourId!)[`${CATEGORY_NAMES[found.cat!]}\n${found.task.source}`] = title;
        return { text: `Güncellendi: ${found.task.title} → ${title} · ${id}` };
      });
    },
  },
  {
    name: 'kibleteyn_gorev_sil',
    title: 'Kıbleteyn: görevi sil',
    description: 'Kıbleteyn görevini siler (kullanıcıya sormadan çağırma). Aynı yazılı görevler birlikte silinir (uygulamadaki gibi). Sonraki görevlerin id’leri kayar.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 120, label: 'id' })!;
      return mutateState(db, draft => {
        const { task, depId, tourId } = locate(draft, id);
        if (depId) {
          const before = departmentSources(draft, depId);
          const customs = recordIn(draft, 'customDepartmentTasks');
          customs[depId] = strings(customs[depId]).filter(entry => entry !== task.source);
          const removed = recordIn(draft, 'departmentRemovedTasks');
          removed[depId] = [...new Set([...strings(removed[depId]), task.source])];
          const edits = recordIn(draft, 'departmentTaskEdits');
          edits[depId] = without(edits[depId], task.source);
          draft.completed = compactCompleted(record(draft.completed), `dept-${depId}-`, before, departmentSources(draft, depId));
        } else {
          // The removed list is per tour, so every category is compacted.
          const before = TOUR_CATEGORIES.map((_, cat) => categorySources(draft, tourId!, cat));
          const mine = recordIn(recordIn(draft, 'programExtraTasks'), tourId!);
          for (const name of Object.keys(mine)) mine[name] = strings(mine[name]).filter(entry => entry !== task.source);
          const removed = recordIn(draft, 'programRemovedTasks');
          removed[tourId!] = [...new Set([...strings(removed[tourId!]), task.source])];
          let completed = record(draft.completed);
          TOUR_CATEGORIES.forEach((_, cat) => { completed = compactCompleted(completed, categoryPrefix(tourId!, cat), before[cat], categorySources(draft, tourId!, cat)); });
          draft.completed = completed;
        }
        return { text: `Silindi: ${task.title} (${task.context})` };
      });
    },
  },
];
