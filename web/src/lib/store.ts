import { t } from '../i18n';
import { create } from 'zustand';
import { clearAll, db, delMeta, getMeta, loadAll, putNotes, setMeta } from './db';
import { drive as realDrive, isNotFound, type DFile, type DriveApi, type Folders } from './drive';
import { accessToken, callFn, cloud as cloudConfigured, loadAuth, removeSessionFile, type AuthState, type Profile } from './google';
import { deviceVersions, dropHistory, snapshot, type Version } from './history';
import { buildBacklinks, computeLinks, plainText, setSyncedSource } from './links';
import { actionValue, runRules } from './automations';
import { planCleanup, referencedFiles, type FileCandidate } from './fileRefs';
import { readingStamp } from './reading';
import { applyTypeSettings, DEFAULT_SETTINGS, isBackKey, relationIds, typeOf, type Note, type Settings, type TypeId } from './types';

export type SyncStatus = 'local' | 'idle' | 'syncing' | 'offline' | 'error';

interface State {
  notes: Record<string, Note>;
  ready: boolean;
  /** Google hesabı; undefined: henüz bilinmiyor, null: giriş yapılmamış */
  account: Profile | null | undefined;
  announcements: boolean;
  /** Yeni kayıt olan kullanıcıya bir kez gösterilen karşılama */
  welcome: boolean;
  settings: Settings;
  sync: { status: SyncStatus; pending: number; last?: string; error?: string };
  /** Başka cihazdan gelen değişiklik sayacı (açık editörün içeriği yenilensin diye) */
  remoteRev: Record<string, number>;
}

let cloud = cloudConfigured;
let api: DriveApi = realDrive;

/** Testler için: sahte Drive ile bulut modunu aç */
export function __useDrive(fake: DriveApi) {
  api = fake;
  cloud = true;
}

export const useStore = create<State>(() => ({
  notes: {},
  ready: false,
  account: cloud ? undefined : null,
  announcements: false,
  welcome: false,
  settings: DEFAULT_SETTINGS,
  sync: { status: cloud ? 'idle' : 'local', pending: 0 },
  remoteRev: {},
}));

// Koleksiyon tanımları ayarlarla değişir (bu cihazda ya da başka cihazdan gelince)
useStore.subscribe((s, prev) => {
  if (s.settings.types !== prev.settings.types || s.settings.installed !== prev.settings.installed) applyTypeSettings(s.settings.types, s.settings.installed ?? []);
});

const set = useStore.setState;
const get = useStore.getState;

export const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

export async function initLocal() {
  const all = await loadAll();
  const settings = (await getMeta<Settings>('settings')) ?? DEFAULT_SETTINGS;
  set({ notes: Object.fromEntries(all.map((n) => [n.id, n])), settings, ready: true });
  void refreshPending();
  // Bulutsuz kullanımda yalnız bu cihazdaki ekler temizlenir (bulutta eşitlemeden sonra çalışır)
  if (!cloud && !localGcTimer) {
    const run = () => void cleanupFiles().catch(() => undefined);
    setTimeout(run, 60_000);
    localGcTimer = setInterval(run, FILE_GC_EVERY);
  }
}
let localGcTimer: ReturnType<typeof setInterval> | undefined;

/** Açılışta kayıtlı Google oturumunu yükler. */
export async function initAuth() {
  const a = await loadAuth();
  set({ account: a?.profile ?? null, announcements: a?.announcements ?? false });
}

/** Girişten sonra: başka bir hesabın yerel verisi kaldıysa temizle. */
export async function onSignedIn(a: AuthState) {
  const owner = await getMeta<string>('ownerSub');
  if (owner && owner !== a.profile.sub) {
    await clearAll();
    await setMeta('auth', a);
  }
  await setMeta('ownerSub', a.profile.sub);
  set({ account: a.profile, announcements: Boolean(a.announcements), welcome: Boolean(a.is_new) });
}

// ---------- yerel değişiklikler ----------

const memQueue = new Map<string, Note>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;

function commit(list: Note[]) {
  const notes = { ...get().notes };
  for (const n of list) {
    notes[n.id] = n;
    memQueue.set(n.id, n);
  }
  set({ notes });
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => void writePending(), 300);
}

export async function writePending() {
  clearTimeout(writeTimer);
  if (!memQueue.size) return;
  const list = [...memQueue.values()];
  memQueue.clear();
  await putNotes(list, cloud);
  void refreshPending();
  scheduleFlush();
}

export function createNote(
  type: TypeId,
  title = '',
  props: Record<string, unknown> = {},
  content: unknown = null,
): Note {
  const t = now();
  const n: Note = {
    id: uid(), type, title, props, content, text: plainText(content), links: [],
    pinned: false, created_at: t, updated_at: t, deleted_at: null,
  };
  // Benzersiz numara alanları: koleksiyondaki en büyük numaranın bir fazlası (silinenler dahil, numara tekrar kullanılmaz)
  for (const def of typeOf(type).props) {
    if (def.kind === 'uid' && typeof n.props[def.key] !== 'number') n.props = { ...n.props, [def.key]: nextUid(type, def.key) };
  }
  // Ters ilişki alanları saklanmaz: kaynak notlara yazılır
  const backs = Object.keys(props).filter(isBackKey);
  if (backs.length) {
    n.props = Object.fromEntries(Object.entries(props).filter(([k]) => !isBackKey(k)));
  }
  n.links = computeLinks(n);
  commit([n]);
  for (const k of backs) setProp(n.id, k, props[k]);
  automate(null, get().notes[n.id] ?? n);
  return n;
}

// ---------- otomasyonlar ----------
let automating = 0;
/** Koleksiyonun kurallarını uygula (yalnızca bu cihazdaki düzenlemelerde; eşitlemeden gelenlerde değil) */
function automate(old: Note | null, n: Note) {
  if (automating > 3) return;
  const rules = get().settings.automations?.[n.type];
  const kinds = new Map(typeOf(n.type).props.map((p) => [p.key, p.kind]));
  // Yerleşik kural: okuma durumu değişince başlama/bitiş tarihleri (bkz. reading.ts)
  const stamp = readingStamp(n.type, old ? old.props : null, n.props, todayStr());
  const ruled = rules?.length ? runRules(rules, old ? old.props : null, n.props, todayStr(), (k) => kinds.get(k)) : null;
  if (!stamp && !ruled) return;
  const patch = { ...stamp, ...ruled };
  automating++;
  try {
    const props = { ...n.props };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete props[k];
      else props[k] = v;
    }
    updateNote(n.id, { props });
  } finally {
    automating--;
  }
}

/** Toplu ekleme (içe aktarma): bağlantıları hesaplanmış hazır notlar. */
/** Düğme alanına basıldı: eylemleri bu kayda uygula (ör. Durum = Bitti, Bitiş = bugün) */
export function runButton(noteId: string, actions: { key: string; value: string }[]) {
  const n = get().notes[noteId];
  if (!n || !actions.length) return;
  const kinds = new Map(typeOf(n.type).props.map((p) => [p.key, p.kind]));
  const props = { ...n.props };
  for (const a of actions) {
    const v = actionValue(a, todayStr(), kinds.get(a.key));
    if (v === undefined) delete props[a.key];
    else props[a.key] = v;
  }
  updateNote(noteId, { props });
}

/** Senkron blok değişince onu kullanan notların bağlantı ve arama metnini yenile */
export function refreshDerived(ids: string[]) {
  const list: Note[] = [];
  for (const id of ids) {
    const n = get().notes[id];
    if (!n) continue;
    const text = plainText(n.content);
    const links = computeLinks(n);
    if (text !== n.text || links.join() !== n.links.join()) list.push({ ...n, text, links });
  }
  if (list.length) commit(list);
}

export function insertNotes(list: Note[]) {
  commit(list.map((n) => ({ ...n, text: plainText(n.content), links: computeLinks(n) })));
}

export type NotePatch = Partial<Pick<Note, 'title' | 'props' | 'content' | 'pinned' | 'type' | 'deleted_at'>>;

export function updateNote(id: string, patch: NotePatch) {
  const old = get().notes[id];
  if (!old) return;
  // Aynı milisaniyede iki düzenleme olursa da sıralama bozulmasın
  let t = now();
  if (t <= old.updated_at) t = new Date(Date.parse(old.updated_at) + 1).toISOString();
  const n: Note = { ...old, ...patch, updated_at: t };
  if ('content' in patch || 'title' in patch) void snapshot(old).catch(() => undefined);
  if ('content' in patch) n.text = plainText(n.content);
  if ('content' in patch || 'props' in patch || 'type' in patch) n.links = computeLinks(n);
  commit([n]);
  if ('props' in patch) automate(old, n);
}

export function setProp(id: string, key: string, value: unknown) {
  const old = get().notes[id];
  if (!old) return;
  if (isBackKey(key)) return setBackRelation(id, key, value);
  const props = { ...old.props };
  if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete props[key];
  else props[key] = value;
  updateNote(id, { props });
  fillPersonRoles(old, key, value);
}

/** Kitaba yazar, filme yönetmen olarak yeni eklenen kişinin Unvan alanı boşsa doldurulur */
const AUTO_ROLE: Record<string, 'author' | 'director'> = { 'book.author': 'author', 'movie.director': 'director' };
function fillPersonRoles(old: Note, key: string, value: unknown) {
  const role = AUTO_ROLE[`${old.type}.${key}`];
  if (!role) return;
  const before = new Set(relationIds(old.props[key]));
  for (const pid of relationIds(value)) {
    const p = get().notes[pid];
    if (before.has(pid) || !p || p.type !== 'person' || (typeof p.props.role === 'string' && p.props.role.trim())) continue;
    updateNote(pid, { props: { ...p.props, role: t(`types.autoRole.${role}`) } });
  }
}

function nextUid(type: string, key: string): number {
  let max = 0;
  for (const n of Object.values(get().notes)) if (n.type === type && typeof n.props[key] === 'number') max = Math.max(max, n.props[key] as number);
  return max + 1;
}

/** Yeni eklenen benzersiz numara alanı: mevcut notlara oluşturulma sırasıyla numara ver */
export function assignUids(type: string, key: string) {
  let next = nextUid(type, key);
  const list = Object.values(get().notes).filter((n) => n.type === type && typeof n.props[key] !== 'number').sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const n of list) updateNote(n.id, { props: { ...n.props, [key]: next++ } });
}

/** Ters ilişki alanı düzenlendi: değeri saklamak yerine kaynak notların ilişki alanlarını güncelle */
function setBackRelation(id: string, key: string, value: unknown) {
  const [srcType, srcKey] = key.slice(1).split('.');
  const want = new Set(relationIds(value));
  const single = Boolean(typeOf(srcType).props.find((p) => p.key === srcKey)?.single);
  for (const n of Object.values(get().notes)) {
    if (n.type !== srcType || n.deleted_at) continue;
    const ids = relationIds(n.props[srcKey]);
    const has = ids.includes(id);
    if (want.has(n.id) && !has) setProp(n.id, srcKey, single ? [id] : [...ids, id]);
    else if (!want.has(n.id) && has) setProp(n.id, srcKey, ids.filter((x) => x !== id));
  }
}

/** Açık editörün içeriği dışarıdan değiştiğinde (şablon, geçmişten geri yükleme) yeniden yüklensin */
export function refreshEditor(id: string) {
  const rev = get().remoteRev;
  set({ remoteRev: { ...rev, [id]: (rev[id] ?? 0) + 1 } });
}

/** Notu kopyala (paylaşım bilgisi kopyalanmaz) */
export function duplicateNote(id: string): Note | undefined {
  const old = get().notes[id];
  if (!old) return undefined;
  const { __share: _s, __shareFiles: _f, ...props } = old.props;
  return createNote(old.type, old.title ? `${old.title} (kopya)` : '', structuredClone(props), old.content ? structuredClone(old.content) : null);
}

export const deleteNote = (id: string) => updateNote(id, { deleted_at: now() });
export const restoreNote = (id: string) => updateNote(id, { deleted_at: null });

// ---------- günlük ----------

export function todayStr(d = new Date()) {
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function findDaily(date: string, notes = get().notes): Note | undefined {
  for (const n of Object.values(notes)) {
    if (n.type === 'daily' && !n.deleted_at && n.props.date === date) return n;
  }
  return undefined;
}

export function ensureDaily(date: string): Note {
  return findDaily(date) ?? createNote('daily', date, { date });
}

// ---------- türetilmiş indeks ----------

let idxFor: Record<string, Note> | null = null;
let idx: { alive: Note[]; backlinks: Map<string, string[]> } = { alive: [], backlinks: new Map() };

export function indexOf(notes: Record<string, Note>) {
  if (idxFor !== notes) {
    // Şablonlar listelerde, aramada ve haritada görünmez
    const alive = Object.values(notes).filter((n) => !n.deleted_at && !n.props.__template);
    idx = { alive, backlinks: buildBacklinks(alive) };
    idxFor = notes;
  }
  return idx;
}

export const useIndex = () => indexOf(useStore((s) => s.notes));

// ---------- ayarlar ----------

export async function saveSettings(settings: Settings) {
  set({ settings });
  await setMeta('settings', settings);
  await setMeta('settingsAt', now());
  await setMeta('settingsDirty', true);
  scheduleFlush();
}

// ---------- Drive eşitlemesi ----------
//
// Çekme: ilk seferde özet dosyası + klasör listesi, sonrasında Drive "changes" akışı.
// Gönderme: outbox'taki her not kendi dosyasına yazılır. Çakışmada son düzenleyen kazanır (updated_at).

const SNAPSHOT_EVERY = 25;
const SNAPSHOT_MAX_AGE = 24 * 3600_000;

let folders: Folders | null = null;

async function getFolders(): Promise<Folders> {
  folders ??= (await getMeta<Folders>('folders')) ?? null;
  if (!folders) {
    folders = await api.ensureFolders();
    await setMeta('folders', folders);
  }
  return folders;
}

async function refreshPending() {
  if (!cloud) return;
  const pending = await (await db()).count('outbox');
  set({ sync: { ...get().sync, pending } });
}

/** Bir dizi işi en fazla n tanesi aynı anda olacak şekilde çalıştırır */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const fileData = (n: Note) => {
  const { synced_at: _s, ...rest } = n;
  return rest;
};
const noteProps = (n: Note) => ({ thalamus: 'note', noteId: n.id, updatedAt: n.updated_at });

async function applyRemote(rows: Note[]) {
  if (!rows.length) return;
  const d = await db();
  const notes = { ...get().notes };
  const rev = { ...get().remoteRev };
  const toPut: Note[] = [];
  for (const r of rows) {
    if (!r?.id || !r.updated_at) continue;
    const pending = memQueue.get(r.id) ?? (await d.get('outbox', r.id));
    if (pending && pending.updated_at >= r.updated_at) continue; // yereldeki daha yeni, o gönderilecek
    if (pending) {
      memQueue.delete(r.id);
      await d.delete('outbox', r.id);
    }
    const local = notes[r.id];
    if (local && local.updated_at >= r.updated_at) continue;
    if (local) {
      rev[r.id] = (rev[r.id] ?? 0) + 1;
      void snapshot(local).catch(() => undefined);
    }
    const n: Note = { ...r, text: r.text ?? plainText(r.content), links: r.links ?? computeLinks(r) };
    notes[r.id] = n;
    toPut.push(n);
  }
  if (!toPut.length) return;
  set({ notes, remoteRev: rev });
  await putNotes(toPut, false);
}

/** Drive dosya listesinden yeni olanları indirir. */
async function applyFiles(files: DFile[]) {
  const d = await db();
  const fetchIds: string[] = [];
  let settingsFile: DFile | null = null;
  for (const f of files) {
    const p = f.appProperties ?? {};
    if (f.trashed) continue;
    if (p.thalamus === 'note' && p.noteId && p.updatedAt) {
      await d.put('driveIds', f.id, p.noteId);
      const local = get().notes[p.noteId];
      const pending = memQueue.get(p.noteId) ?? (await d.get('outbox', p.noteId));
      const newest = [local?.updated_at, pending?.updated_at].filter(Boolean).sort().pop();
      if (!newest || p.updatedAt > newest) fetchIds.push(f.id);
    } else if (p.thalamus === 'settings') {
      settingsFile = f;
    }
  }
  const got: Note[] = [];
  await pool(fetchIds, 6, async (id) => {
    try {
      got.push(await api.readJson<Note>(id));
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  });
  await applyRemote(got);
  if (settingsFile) await pullSettings(settingsFile);
}

async function pullSettings(f: DFile) {
  await setMeta('settingsFileId', f.id);
  const remoteAt = f.appProperties?.updatedAt ?? '';
  const localAt = (await getMeta<string>('settingsAt')) ?? '';
  if (remoteAt <= localAt) return;
  const s = await api.readJson<Settings>(f.id);
  const settings = { ...DEFAULT_SETTINGS, ...s };
  set({ settings });
  await setMeta('settings', settings);
  await setMeta('settingsAt', remoteAt);
  await delMeta('settingsDirty');
}

async function fullPull() {
  const start = await api.startPageToken();
  const f = await getFolders();
  const rootFiles = await api.list(f.root);
  const noteFiles = await api.list(f.notes);
  const present = new Set(noteFiles.map((x) => x.appProperties?.noteId).filter(Boolean));
  const snap = rootFiles.find((x) => x.appProperties?.thalamus === 'snapshot');
  if (snap) {
    await setMeta('snapshotId', snap.id);
    const data = await api.readJson<{ notes: Note[] }>(snap.id).catch(() => ({ notes: [] as Note[] }));
    await applyRemote((data.notes ?? []).filter((n) => present.has(n.id)));
  }
  await applyFiles([...rootFiles.filter((x) => x.appProperties?.thalamus === 'settings'), ...noteFiles]);
  await setMeta('changesToken', start);
}

async function pull() {
  const token = await getMeta<string>('changesToken');
  if (!token) return fullPull();
  const { files, removed, next } = await api.changes(token);
  await applyFiles(files);
  if (removed.length) await purgeRemoved(removed);
  await setMeta('changesToken', next);
}

/** Başka cihazda kalıcı silinen notları bu cihazdan da kaldır */
async function purgeRemoved(fileIds: string[]) {
  const d = await db();
  const gone = new Set(fileIds);
  const ids: string[] = [];
  let cur = await d.transaction('driveIds').store.openCursor();
  while (cur) {
    if (gone.has(cur.value)) ids.push(cur.key as string);
    cur = await cur.continue();
  }
  for (const id of ids) await purgeLocal(id);
}

async function purgeLocal(id: string) {
  const d = await db();
  memQueue.delete(id);
  await dropHistory(id).catch(() => undefined);
  await Promise.all([d.delete('notes', id), d.delete('outbox', id), d.delete('driveIds', id)]);
  if (get().notes[id]) {
    const notes = { ...get().notes };
    delete notes[id];
    set({ notes });
  }
}

/** Notu kalıcı olarak siler (bu cihazdan, Drive'dan ve diğer cihazlardan). */
export async function purgeNote(id: string) {
  const d = await db();
  const fileId = await d.get('driveIds', id);
  await purgeLocal(id);
  if (cloud && get().account && fileId) {
    try {
      await api.remove(fileId);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    // Özet dosyası hemen yenilensin ki yeni cihazlarda geri gelmesin
    await maybeSnapshot(await getFolders(), true).catch(() => undefined);
  }
}

export async function publicFile(fileId: string) {
  if (cloud && api.setPublic) await api.setPublic(fileId, true);
}

export async function unpublicFile(fileId: string) {
  if (cloud && api.setPublic) await api.setPublic(fileId, false).catch((e) => {
    if (!isNotFound(e)) throw e;
  });
}

/** Depolama göstergesi için: Drive kotası + Thalamus klasörünün boyutu. Bulut yoksa null. */
export async function driveStorage(): Promise<{ limit?: number; usage: number; thalamus: number } | null> {
  if (!cloud || !get().account || !api.quota || !api.treeSize) return null;
  const [q, thalamus] = await Promise.all([api.quota(), getFolders().then((f) => api.treeSize!(f.root))]);
  return { ...q, thalamus };
}

/** Notun sürümleri (yeniden eskiye): bu cihaz + Drive */
export async function noteVersions(id: string): Promise<Version[]> {
  const out = await deviceVersions(id);
  if (cloud && get().account && api.revisions && api.readRevision && navigator.onLine) {
    const fileId = await (await db()).get('driveIds', id);
    if (fileId) {
      try {
        const revs = await api.revisions(fileId);
        for (const r of revs) {
          out.push({
            key: `g:${r.id}`, at: r.modifiedTime, title: '', props: {}, content: null, source: 'drive',
            load: () => api.readRevision!<Note>(fileId, r.id),
          });
        }
      } catch {
        /* Drive geçmişi alınamadıysa yalnız cihaz sürümleri */
      }
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** Eski sürümü geri yükle (mevcut hali önce geçmişe kaydedilir) */
export async function restoreVersion(id: string, v: { title: string; props: Record<string, unknown>; content: unknown }) {
  const cur = get().notes[id];
  if (!cur) return;
  await snapshot(cur, true);
  updateNote(id, { title: v.title, props: v.props, content: v.content });
  refreshEditor(id);
}

/** Çöp kutusunu boşalt; olderThanDays verilirse yalnızca o kadar günden eski olanlar */
export async function emptyTrash(olderThanDays = 0) {
  const limit = Date.now() - olderThanDays * 864e5;
  const ids = Object.values(get().notes).filter((n) => n.deleted_at && Date.parse(n.deleted_at) <= limit).map((n) => n.id);
  for (const id of ids) await purgeNote(id);
  return ids.length;
}

let flushing = false;
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleFlush() {
  if (!cloud || !get().account) return;
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => void push().catch(onSyncError), 2000);
}

async function push() {
  if (!cloud || !get().account || flushing || !navigator.onLine) return;
  flushing = true;
  try {
    await writePending();
    const d = await db();
    const f = await getFolders();
    const items = await d.getAll('outbox');
    await pool(items, 4, async (it) => {
      let id = await d.get('driveIds', it.id);
      if (id) {
        try {
          await api.updateJson(id, fileData(it), noteProps(it));
        } catch (e) {
          if (!isNotFound(e)) throw e;
          id = undefined;
        }
      }
      if (!id) {
        id = await api.createJson(f.notes, `${it.id}.json`, fileData(it), noteProps(it));
        await d.put('driveIds', id, it.id);
      }
      const cur = await d.get('outbox', it.id);
      if (cur && cur.updated_at === it.updated_at) await d.delete('outbox', it.id);
    });
    if (items.length) await setMeta('sinceSnapshot', ((await getMeta<number>('sinceSnapshot')) ?? 0) + items.length);
    await pushSettings(f);
    await maybeSnapshot(f);
    set({ sync: { ...get().sync, status: 'idle', last: now(), error: undefined } });
  } finally {
    flushing = false;
    await refreshPending();
  }
}

async function pushSettings(f: Folders) {
  if (!(await getMeta<boolean>('settingsDirty'))) return;
  const at = (await getMeta<string>('settingsAt')) ?? now();
  const props = { thalamus: 'settings', updatedAt: at };
  let id = await getMeta<string>('settingsFileId');
  if (id) {
    try {
      await api.updateJson(id, get().settings, props);
    } catch (e) {
      if (!isNotFound(e)) throw e;
      id = undefined;
    }
  }
  if (!id) await setMeta('settingsFileId', await api.createJson(f.root, 'settings.json', get().settings, props));
  await delMeta('settingsDirty');
}

/** Yeni bir cihazın hızlı açılması için ara ara bütün notları tek dosyaya yazar. */
async function maybeSnapshot(f: Folders, force = false) {
  const since = (await getMeta<number>('sinceSnapshot')) ?? 0;
  const at = (await getMeta<number>('snapshotAt')) ?? 0;
  if (!force && (since === 0 || (since < SNAPSHOT_EVERY && Date.now() - at < SNAPSHOT_MAX_AGE))) return;
  const data = { app: 'thalamus', version: 1, at: now(), notes: Object.values(get().notes).map(fileData) };
  const props = { thalamus: 'snapshot', updatedAt: data.at };
  let id = await getMeta<string>('snapshotId');
  if (id) {
    try {
      await api.updateJson(id, data, props);
    } catch (e) {
      if (!isNotFound(e)) throw e;
      id = undefined;
    }
  }
  if (!id) await setMeta('snapshotId', await api.createJson(f.root, 'snapshot.json', data, props));
  await setMeta('sinceSnapshot', 0);
  await setMeta('snapshotAt', Date.now());
}

function onSyncError(e: unknown) {
  if ((e as Error | undefined)?.name === 'AuthRevokedError') {
    set({ account: null, sync: { ...get().sync, status: 'error', error: t('auth.expired') } });
    return;
  }
  if (isNotFound(e)) {
    // Kullanıcı Drive'daki Thalamus klasörünü silmiş olabilir: baştan kur
    folders = null;
    void Promise.all(['folders', 'changesToken', 'snapshotId', 'settingsFileId'].map(delMeta)).then(async () => {
      (await db()).clear('driveIds');
      await putNotes(Object.values(get().notes), true);
      await setMeta('settingsDirty', true);
    });
  }
  const offline = !navigator.onLine;
  set({
    sync: {
      ...get().sync,
      status: offline ? 'offline' : 'error',
      error: offline ? undefined : e instanceof Error ? e.message : String(e),
    },
  });
}

const afterSync: (() => void)[] = [];
/** Başarılı her eşitlemeden sonra çalışacak işler (ör. Google Takvim) */
export const onAfterSync = (fn: () => void) => afterSync.push(fn);

let syncing: Promise<void> | null = null;

export function syncNow(): Promise<void> {
  if (!cloud || !get().account) return Promise.resolve();
  if (!navigator.onLine) {
    set({ sync: { ...get().sync, status: 'offline' } });
    return Promise.resolve();
  }
  syncing ??= (async () => {
    set({ sync: { ...get().sync, status: 'syncing' } });
    try {
      await pull();
      await push();
      set({ sync: { ...get().sync, status: 'idle', last: now(), error: undefined } });
      afterSync.forEach((fn) => fn());
      void cleanupFiles().catch(() => undefined);
    } catch (e) {
      onSyncError(e);
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

let started = false;

export function startSync() {
  if (!cloud || started) return;
  started = true;
  void (async () => {
    // İlk eşitleme: yerel modda (girişten önce) yazılmış notlar da gönderilsin
    if (!(await getMeta<string>('changesToken'))) {
      const local = Object.values(get().notes);
      if (local.length) await putNotes(local, true);
    }
    await syncNow();
    await emptyTrash(30).catch(() => undefined);
  })();
  let last = 0;
  const soon = () => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    void syncNow();
  };
  window.addEventListener('focus', soon);
  window.addEventListener('online', () => void syncNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') soon();
    else void writePending().then(() => push()).catch(onSyncError);
  });
  // Açıkken yarım dakikada bir başka cihazlardan gelenlere bak
  setInterval(() => {
    if (document.visibilityState === 'visible') void syncNow();
  }, 30_000);
}

// ---------- hesap ----------

/**
 * Signs out on this device. If some changes could not reach Drive (offline, server down),
 * nothing is cleared and they are returned, so the caller can warn and save a backup first.
 */
export async function signOut(opts?: { force?: boolean }): Promise<{ pending: Note[] } | void> {
  await writePending();
  await push().catch(() => undefined);
  const left = await (await db()).getAll('outbox');
  if (left.length && !opts?.force) return { pending: left };
  await clearAll();
  location.hash = '#/';
  location.reload();
}

/** Kullanıcı kaydını siler ve uygulamanın Google iznini geri alır (bütün cihazlarda oturum kapanır); istenirse Drive'daki Thalamus klasörünü de siler. */
export async function deleteAccount(alsoDrive: boolean) {
  const token = await accessToken();
  if (!alsoDrive) {
    // Son değişiklikler (ör. az önce silinen takvimin ayarı) Drive'a yazılmadan izin geri alınmasın
    for (let i = 0; i < 40 && flushing; i++) await new Promise((r) => setTimeout(r, 250));
    await push().catch(() => undefined);
  }
  if (alsoDrive) {
    const f = folders ?? (await getMeta<Folders>('folders'));
    if (f) await api.remove(f.root).catch((e) => {
      if (!isNotFound(e)) throw e;
    });
  } else await removeSessionFile(token);
  const a = await loadAuth();
  await callFn({ action: 'revoke', session: a?.session, refresh_token: a?.refresh_token, access_token: token });
  await clearAll();
  location.hash = '#/';
  location.reload();
}

export async function setAnnouncements(v: boolean) {
  await callFn({ action: 'settings', access_token: await accessToken(), announcements: v });
  set({ announcements: v });
  const a = await loadAuth();
  if (a) await setMeta('auth', { ...a, announcements: v });
}

// ---------- herkese açık paylaşım dosyaları ----------
// Paylaşılan not, Thalamus klasöründe "bağlantıya sahip olan görebilir" ayarlı bir JSON dosyasıdır; bağlantı onun kimliğidir.

/** Drive dosya kimliği mi (eski sürümlerin kısa paylaşım kimliklerinden ayırmak için) */
export const isDriveShareId = (id: unknown): id is string => typeof id === 'string' && id.length > 20;

export async function writeShareFile(existing: unknown, noteId: string, title: string, data: unknown): Promise<string> {
  const props = { thalamus: 'share', noteId };
  if (isDriveShareId(existing)) {
    try {
      await api.updateJson(existing, data, props);
      return existing;
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
  const f = await getFolders();
  const id = await api.createJson(f.root, t('auth.sharedFile', { title: title.slice(0, 80) || t('auth.sharedFallback') }), data, props);
  await api.setPublic?.(id, true);
  return id;
}

export async function removeShareFile(id: unknown) {
  if (!isDriveShareId(id)) return;
  await api.remove(id).catch((e) => {
    if (!isNotFound(e)) throw e;
  });
}

// ---------- dosyalar (görsel, PDF) ----------
//
// "Drive'a yükle" (varsayılan): gd://<dosya kimliği>, her cihazda görünür, bu cihazda önbelleğe alınır.
// "Sadece bu cihazda": local://<kimlik>, yalnızca yüklendiği cihazda görünür.

export type AttachMode = 'drive' | 'local';

export const getAttachMode = (): AttachMode => {
  try {
    return (localStorage.getItem('attachMode') as AttachMode) || 'drive';
  } catch {
    return 'drive';
  }
};

export async function uploadFile(file: File | Blob, name: string): Promise<string> {
  const d = await db();
  if (!cloud || !get().account || getAttachMode() === 'local') {
    const key = uid();
    await d.put('blobs', file, `local:${key}`);
    return `local://${key}#${encodeURIComponent(name)}`;
  }
  const f = await getFolders();
  const id = await api.uploadBlob(f.files, name, file);
  await d.put('blobs', file, `gd:${id}`);
  return `gd://${id}#${encodeURIComponent(name)}`;
}

const urls = new Map<string, Promise<string>>();

export function resolveFileUrl(src: string): Promise<string> {
  if (!/^(gd|local):\/\//.test(src)) return Promise.resolve(src);
  let p = urls.get(src);
  if (!p) {
    p = (async () => {
      const d = await db();
      const [scheme, rest] = src.split('://');
      const id = rest.split('#')[0];
      const key = `${scheme}:${id}`;
      let blob = await d.get('blobs', key);
      if (!blob) {
        if (scheme === 'local') throw new Error(t('auth.localOnly'));
        blob = await api.readBlob(id);
        await d.put('blobs', blob, key);
      }
      return URL.createObjectURL(blob);
    })();
    p.catch(() => urls.delete(src));
    urls.set(src, p);
  }
  return p;
}

window.addEventListener('beforeunload', () => void writePending());

// Senkron blok içerikleri bağlantı ve arama metni hesabına katılsın
setSyncedSource((sid) => useStore.getState().settings.synced?.[sid]?.content ?? null);

// ---------- kullanılmayan eklerin temizliği ----------
//
// Bir görsel/dosya uygulamadan kaldırılınca (alan, editör bloğu, kapak, not kalıcı silinince) Drive'daki
// dosyası kendiliğinden silinmez; aynı dosya kopyalanmış başka bir notta da geçebilir. Bu yüzden eşitlemeden
// sonra bütün notlar taranır: hiçbir notta (çöptekiler dahil) ve ayarlarda geçmeyen ekler, en az
// FILE_GRACE boyunca kullanılmaz kalırsa Drive çöp kutusuna taşınır (30 gün içinde geri alınabilir) ve
// bu cihazdaki kopyası silinir. "Sadece bu cihazda" (local://) ekler de aynı kuralla temizlenir.

const FILE_GRACE = 15 * 60_000;
const FILE_GC_EVERY = 10 * 60_000;
let fileGcAt = 0;
let fileGcRunning = false;

export async function cleanupFiles(force = false): Promise<string[]> {
  if (fileGcRunning || (!force && Date.now() - fileGcAt < FILE_GC_EVERY)) return [];
  if (!get().ready) return [];
  fileGcRunning = true;
  fileGcAt = Date.now();
  try {
    await writePending();
    const d = await db();
    const blobKeys = (await d.getAllKeys('blobs')).map(String);
    const cands: FileCandidate[] = blobKeys.filter((k) => k.startsWith('local:')).map((key) => ({ key }));
    // Drive tarafı yalnız bütün yerel değişiklikler gönderilmişken (başka cihazın notları da çekilmişken) taranır
    let driveIds: Set<string> | null = null;
    if (cloud && get().account && api.listCreated && api.trash && navigator.onLine && (await d.count('outbox')) === 0 && (await getMeta<string>('changesToken'))) {
      const f = await getFolders();
      const files = await api.listCreated(f.files);
      driveIds = new Set(files.map((x) => x.id));
      for (const x of files) cands.push({ key: `gd:${x.id}`, createdMs: Date.parse(x.createdTime) || 0 });
    }
    const st = get();
    const refs = referencedFiles(Object.values(st.notes), st.settings);
    const since = (await getMeta<Record<string, number>>('fileOrphans')) ?? {};
    const plan = planCleanup(cands, refs, since, Date.now(), FILE_GRACE);
    const removed: string[] = [];
    for (const key of plan.remove) {
      if (key.startsWith('gd:')) {
        try {
          await api.trash!(key.slice(3));
        } catch (e) {
          // Bu sefer olmadıysa sonraki temizlikte yeniden denensin (bekleme süresi baştan başlamasın)
          if (!isNotFound(e)) {
            plan.since[key] = since[key] ?? Date.now();
            continue;
          }
        }
      }
      await d.delete('blobs', key);
      removed.push(key);
    }
    // Drive'da artık olmayan ve kullanılmayan dosyaların bu cihazdaki önbelleği
    if (driveIds) {
      for (const k of blobKeys) {
        if (k.startsWith('gd:') && !driveIds.has(k.slice(3)) && !refs.has(k)) await d.delete('blobs', k);
      }
    }
    for (const k of removed) {
      const [scheme, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
      for (const src of [...urls.keys()]) if (src.startsWith(`${scheme}://${id}`)) urls.delete(src);
    }
    await setMeta('fileOrphans', plan.since);
    return removed;
  } finally {
    fileGcRunning = false;
  }
}
