import { insertIndexedRecord } from '../../app/task-order';
import { removeProjectTaskState, visibleProjectTaskEntries, type ProjectTaskDetails } from '../../app/projects/project-types';
import { mutateState, readState } from '../state';
import { ToolError, flag, record, recordIn, text, type Json, type ToolDef } from './types';

// Project tasks. Built-in projects are an exact copy of projectSeed in app/page.tsx (tests/mcp.test.mjs
// fails if it drifts). Task ids are project-<projectId>-<position>; the list logic is the web app's own.

type Project = { id: string; title: string; stage: number; progress: number; color: string; due: string; tags: string[]; tasks: string[] };
export const PROJECT_SEED: Project[] = [
  { id: 'pos', title: 'Personal OS', stage: 1, progress: 68, color: 'violet', due: '31 Ağu', tags: ['Product', 'UI'], tasks: ['Navigasyon ve shell', 'Home etkileşimleri', 'Mobil görünüm', 'Demo veri sistemi'] },
  { id: 'orbit', title: 'Interactive Orbit Explorer', stage: 0, progress: 18, color: 'blue', due: '18 Eyl', tags: ['WebGL', 'Space'], tasks: ['Araştırma', 'Yörünge prototipi', 'Gezegen detayları'] },
  { id: 'future', title: 'Future UI Experiments', stage: 2, progress: 82, color: 'rose', due: '26 Ağu', tags: ['R&D'], tasks: ['Glass yüzeyler', 'Motion testleri', 'Dokunma geri bildirimi'] },
  { id: 'fitness', title: 'Fitness Uygulaması', stage: 0, progress: 12, color: 'mint', due: '03 Eki', tags: ['Mobile'], tasks: ['Kullanıcı akışı', 'Hareket kütüphanesi', 'İstatistik ekranı'] },
  { id: 'notes', title: 'Not Uygulaması', stage: 3, progress: 100, color: 'sand', due: 'Bitti', tags: ['Prototype'], tasks: ['Hızlı giriş', 'Etiketler', 'Arama'] },
  { id: 'story', title: 'Story / Sosyal Medya Uygulaması', stage: 0, progress: 8, color: 'violet', due: 'Fikir', tags: ['Social', 'Mobile'], tasks: ['Temel problem', 'Akış eskizleri', 'Etkileşim prototipi'] },
  { id: 'agri', title: 'Tarım Uygulaması', stage: 0, progress: 6, color: 'mint', due: 'Fikir', tags: ['Field', 'Product'], tasks: ['Kullanıcı senaryosu', 'Veri görünümü', 'Mobil panel'] },
  { id: 'football', title: 'Futbol Simülatörü', stage: 0, progress: 5, color: 'blue', due: 'Fikir', tags: ['Simulation', 'Game'], tasks: ['Oyun döngüsü', 'Maç motoru', 'İstatistik UI'] },
  { id: 'space-sim', title: 'Uzay Simülasyonları', stage: 0, progress: 10, color: 'blue', due: 'Havuz', tags: ['Space', 'Physics'], tasks: ['Konu havuzu', 'Fizik modeli', 'Görsel deney'] },
  { id: 'dino', title: 'Dinozor İnteraktif Deneyimi', stage: 0, progress: 4, color: 'rose', due: 'Havuz', tags: ['Dinosaur', 'Interactive'], tasks: ['Deneyim fikri', 'Müze UI', 'Mini oyun prototipi'] },
  { id: 'custom-ui', title: 'PC ve Telefon UI Özelleştirmeleri', stage: 0, progress: 14, color: 'sand', due: 'Havuz', tags: ['Content', 'UI'], tasks: ['Konu araştırması', 'Örnek sistem', 'İçerik formatı'] },
  { id: 'retro-system', title: 'Retro-Futuristic Tasarım Serisi', stage: 0, progress: 9, color: 'rose', due: 'Havuz', tags: ['Retro', 'Future'], tasks: ['Telefon sistemi', 'Uzay aracı kokpiti', 'Görsel dil seti'] },
];

type Subtasks = Record<string, { id: string; title: string }[]>;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const MAX_TITLE = 240;

function deleted(state: Json) {
  const value = state.deletedProjects;
  return new Set(Array.isArray(value) ? strings(value) : Object.entries(record(value)).filter(([, flagged]) => flagged === true).map(([id]) => id));
}

function projects(state: Json): Project[] {
  const gone = deleted(state);
  const edits = record(state.projectEdits);
  const customs = (Array.isArray(state.customProjects) ? state.customProjects : []).map(record).filter(entry => typeof entry.id === 'string');
  return [...PROJECT_SEED, ...customs].map(entry => ({ ...entry, ...record(edits[entry.id as string]) }) as unknown as Project)
    .filter(project => !gone.has(project.id))
    .map(project => ({ ...project, tasks: strings(project.tasks), title: String(project.title ?? project.id) }));
}

const extras = (state: Json, id: string) => strings(record(state.projectExtraTasks)[id]);
const removed = (state: Json, id: string) => strings(record(state.projectRemovedTasks)[id]);
const tasksOf = (state: Json, project: Project) => visibleProjectTaskEntries(project.tasks, extras(state, project.id), removed(state, project.id));

function findProject(state: Json, value: string) {
  const all = projects(state);
  const wanted = value.toLocaleLowerCase('tr');
  const project = all.find(entry => entry.id === value) ?? all.find(entry => entry.title.toLocaleLowerCase('tr') === wanted);
  if (!project) throw new ToolError(`Proje bulunamadı: "${value}". Projeler: ${all.map(entry => `${entry.id} (${entry.title})`).join(', ')}.`);
  return project;
}

function locate(state: Json, id: string) {
  for (const project of projects(state)) {
    const prefix = `project-${project.id}-`;
    const index = id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)) ? Number(id.slice(prefix.length)) : -1;
    const entry = index >= 0 ? tasksOf(state, project)[index] : undefined;
    if (entry) return { project, index, entry };
  }
  throw new ToolError(`${id} bulunamadı. proje_listele ile güncel id’lere bak.`);
}

const projectSchema = { type: 'string', description: 'Proje id’si ya da tam adı; proje_listele gösterir.' };
const writes = (destructive: boolean, idempotent: boolean) => ({ readOnlyHint: false, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: false });
const idOnly = { id: { type: 'string', description: 'Görev id’si, ör. project-pos-0.' } };

export const projectTools: ToolDef[] = [
  {
    name: 'proje_listele',
    title: 'Projeler: göster',
    description: 'Parametresiz: tüm projeler ve ilerleme. proje: o projenin görevleri, alt görevleri ve görev notları. Projenin notları/bağlantıları/diyagramları: orbit_veri_oku ["projectWorkspaces", id].',
    inputSchema: { type: 'object', properties: { proje: projectSchema }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { db }) {
      const wanted = text(args, 'proje', { max: 200, label: 'proje' });
      const { state } = await readState(db);
      const completed = record(state.completed);
      if (!wanted) {
        return projects(state).map(project => {
          const tasks = tasksOf(state, project);
          return `- ${project.title} · ${project.id}: ${tasks.filter((_, index) => completed[`project-${project.id}-${index}`] === true).length}/${tasks.length} görev, ${project.due ?? ''}`;
        }).join('\n') || 'Proje yok.';
      }
      const project = findProject(state, wanted);
      const subtasks = record(state.projectSubtasks) as Subtasks;
      const details = record(state.projectTaskDetails);
      const lines = tasksOf(state, project).flatMap((task, index) => {
        const id = `project-${project.id}-${index}`;
        const note = record(details[id]).note;
        return [`${task.title.startsWith('>') ? '  ' : ''}- ${completed[id] === true ? '[x]' : '[ ]'} ${task.title.replace(/^>\s*/, '')} · ${id}`,
          ...(typeof note === 'string' && note ? [`    not: ${note}`] : []),
          ...(subtasks[`${project.id}:${index}`] ?? []).map(sub => `    - ${completed[sub.id] === true ? '[x]' : '[ ]'} ${sub.title} · ${sub.id}`)];
      });
      return [`${project.title} (${project.id}):`, ...(lines.length ? lines : ['- görev yok'])].join('\n');
    },
  },
  {
    name: 'proje_gorev_ekle',
    title: 'Projeler: görev ekle',
    description: 'Projeye görev ekler; uygulamadaki gibi listenin en üstüne gelir.',
    inputSchema: { type: 'object', properties: { proje: projectSchema, baslik: { type: 'string', maxLength: MAX_TITLE } }, required: ['proje', 'baslik'], additionalProperties: false },
    annotations: writes(false, false),
    async run(args, { db }) {
      const wanted = text(args, 'proje', { required: true, max: 200, label: 'proje' })!;
      const title = text(args, 'baslik', { required: true, max: MAX_TITLE, label: 'baslik' })!.replace(/^>\s*/, '');
      return mutateState(db, draft => {
        const project = findProject(draft, wanted);
        draft.completed = insertIndexedRecord(record(draft.completed), `project-${project.id}-`);
        draft.projectSubtasks = insertIndexedRecord(record(draft.projectSubtasks), `${project.id}:`);
        draft.projectTaskDetails = insertIndexedRecord(record(draft.projectTaskDetails), `project-${project.id}-`);
        recordIn(draft, 'projectExtraTasks')[project.id] = [...extras(draft, project.id), title];
        return { text: `${project.title} görevi eklendi: ${title} · project-${project.id}-0` };
      });
    },
  },
  {
    name: 'proje_gorev_tamamla',
    title: 'Projeler: görevi tamamla',
    description: 'Proje görevini tamamlandı ya da açık yapar.',
    inputSchema: { type: 'object', properties: { ...idOnly, tamamlandi: { type: 'boolean', default: true } }, required: ['id'], additionalProperties: false },
    annotations: writes(false, true),
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 200, label: 'id' })!;
      const target = flag(args, 'tamamlandi', true, 'tamamlandi');
      return mutateState(db, draft => {
        const { entry } = locate(draft, id);
        const completed = recordIn(draft, 'completed');
        if ((completed[id] === true) === target) return { text: `Zaten ${target ? 'tamamlanmış' : 'açık'}: ${entry.title}`, write: false };
        if (target) completed[id] = true; else delete completed[id];
        return { text: `${target ? 'Tamamlandı' : 'Yeniden açıldı'}: ${entry.title} · ${id}` };
      });
    },
  },
  {
    name: 'proje_gorev_duzenle',
    title: 'Projeler: görevi düzenle',
    description: 'Proje görevinin başlığını değiştirir.',
    inputSchema: { type: 'object', properties: { ...idOnly, baslik: { type: 'string', maxLength: MAX_TITLE } }, required: ['id', 'baslik'], additionalProperties: false },
    annotations: writes(false, true),
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 200, label: 'id' })!;
      const title = text(args, 'baslik', { required: true, max: MAX_TITLE, label: 'baslik' })!.replace(/^>\s*/, '');
      return mutateState(db, draft => {
        const { project, entry } = locate(draft, id);
        const rename = (task: string, index: number, at: number) => index === at ? `${task.startsWith('>') ? '> ' : ''}${title}` : task;
        if (entry.sourceIndex < project.tasks.length) {
          const edits = recordIn(draft, 'projectEdits');
          edits[project.id] = { ...record(edits[project.id]), tasks: project.tasks.map((task, index) => rename(task, index, entry.sourceIndex)) };
        } else {
          recordIn(draft, 'projectExtraTasks')[project.id] = extras(draft, project.id).map((task, index) => rename(task, index, entry.sourceIndex - project.tasks.length));
        }
        return { text: `Güncellendi: ${entry.title} → ${title} · ${id}` };
      });
    },
  },
  {
    name: 'proje_gorev_sil',
    title: 'Projeler: görevi sil',
    description: 'Proje görevini (altındaki satırlarla) siler; kullanıcıya sormadan çağırma. Sonraki görevlerin id’leri kayar.',
    inputSchema: { type: 'object', properties: idOnly, required: ['id'], additionalProperties: false },
    annotations: writes(true, false),
    async run(args, { db }) {
      const id = text(args, 'id', { required: true, max: 200, label: 'id' })!;
      return mutateState(db, draft => {
        const { project, index, entry } = locate(draft, id);
        const result = removeProjectTaskState(project.id, project.tasks, extras(draft, project.id), index, {
          removedTasks: removed(draft, project.id), completed: record(draft.completed) as Record<string, boolean>,
          subtasks: record(draft.projectSubtasks) as Subtasks, details: record(draft.projectTaskDetails) as Record<string, ProjectTaskDetails>,
        });
        draft.completed = result.completed;
        draft.projectSubtasks = result.subtasks;
        draft.projectTaskDetails = result.details;
        recordIn(draft, 'projectRemovedTasks')[project.id] = result.removedTasks;
        return { text: `Silindi: ${entry.title} (${project.title})` };
      });
    },
  },
];
