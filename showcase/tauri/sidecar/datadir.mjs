// Where Horizon keeps everything: one visible folder, ~/Horizon, with Agents/, Skills/ and Data/ (settings, memory,
// chats, logs, usage, jobs, MCP servers, sync state, catalogs). Sign-in stays in ~/.gg/auth.json (shared with GG Coder).
// Data used to live in ~/Roamies, and before that in ~/.gg/sidekick and ~/.gg/sidekick.json. The first run after the
// update copies the old place across, checks the copy and only then switches; the old copy is never deleted (it gets
// a MOVED.txt), and if anything fails this run keeps using it.
// ROAMIES_DATA_DIR (tests and benchmarks) stands in for the home folder, so they exercise the same migration.
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKIP = (name) => name === '.DS_Store' || name.endsWith('.tmp') || name === 'MOVED.txt';
const TMP = /^\.Data-(\d+)\.tmp$/;          // a copy of the data in progress, inside the folder
const TMP_ROOT = /^\.Horizon-(\d+)\.tmp$/;  // a copy of the whole folder in progress, beside it

export const baseDir = (env = process.env) => env.ROAMIES_DATA_DIR || os.homedir();
export const roamiesDir = (env = process.env) => path.join(baseDir(env), 'Horizon');

// The old layouts: <base>/Roamies (the folder until Horizon), or before that ~/.gg/sidekick and ~/.gg/sidekick.json
// (or <ROAMIES_DATA_DIR>/sidekick(.json) in tests).
export const oldBase = (env = process.env) => env.ROAMIES_DATA_DIR || path.join(os.homedir(), '.gg');

/** Every path, new and old: `base` holds Horizon/ and the Roamies/ it replaces, `old` holds the old sidekick/. */
export function layout(base, old) {
  const root = path.join(base, 'Horizon');
  return {
    root,
    dir: path.join(root, 'Data'),
    config: path.join(root, 'Data', 'settings.json'),
    prevRoot: path.join(base, 'Roamies'), // where it kept everything until Horizon
    oldDir: path.join(old, 'sidekick'),
    oldConfig: path.join(old, 'sidekick.json'),
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

// Files to bring across, as [from, to-relative-to-Data]; models/ is renamed across afterwards instead.
function plan(L) {
  const out = [];
  const walk = (from, rel) => {
    for (const e of readdirSync(from, { withFileTypes: true })) {
      if (SKIP(e.name) || (!rel && e.name === 'models')) continue;
      const src = path.join(from, e.name), dst = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) { out.push([src, dst, true]); walk(src, dst); } else if (e.isFile()) out.push([src, dst, false]);
    }
  };
  if (isDir(L.oldDir)) walk(L.oldDir, '');
  if (existsSync(L.oldConfig)) out.push([L.oldConfig, 'settings.json', false]);
  if (existsSync(`${L.oldConfig}.bak`)) out.push([`${L.oldConfig}.bak`, 'settings.json.bak', false]);
  return out;
}

// The whole Roamies folder instead: everything under it, with Data/models (the speech model) left for the rename.
function planRoot(from) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP(e.name) || (rel === 'Data' && e.name === 'models')) continue;
      const src = path.join(dir, e.name), dst = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) { out.push([src, dst, true]); walk(src, dst); } else if (e.isFile()) out.push([src, dst, false]);
    }
  };
  walk(from, '');
  return out;
}

function copyOne(src, dst) {
  copyFileSync(src, dst);
  chmodSync(dst, 0o600); // the store keeps every data file private
  const st = statSync(src);
  const fd = openSync(dst, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  utimesSync(dst, st.atime, st.mtime);
}

const parses = (file) => { try { JSON.parse(readFileSync(file, 'utf8')); return true; } catch { return false; } };

function verify(files, tmp) {
  for (const [src, rel, dir] of files) {
    const dst = path.join(tmp, rel);
    if (dir) { if (!isDir(dst)) throw new Error(`${rel} is missing from the copy`); continue; }
    if (!existsSync(dst) || statSync(dst).size !== statSync(src).size) throw new Error(`${rel} didn't copy whole`);
    const name = path.basename(rel);
    if ((name === 'memory.json' || name === 'settings.json') && parses(src) && !parses(dst)) throw new Error(`${rel} doesn't read back`);
  }
}

// Into the shell a crashed run left behind: each part moves into place, a clash of directories merges and a clash of
// files goes to the migrated copy (the folder's own Data/ never clashes — it is checked before any of this runs).
function mergeMove(src, dst) {
  if (!existsSync(dst)) { renameSync(src, dst); return; }
  if (isDir(src) && isDir(dst)) { for (const n of readdirSync(src)) mergeMove(path.join(src, n), path.join(dst, n)); return; }
  rmSync(dst, { recursive: true, force: true });
  renameSync(src, dst);
}

/**
 * Moves old data into Horizon once: copy to a temporary folder, check it, rename it into place in one step. The old
 * place is the Roamies folder when it has the data, the pre-Roamies layout (~/.gg/sidekick) otherwise.
 * Returns the paths to use this run; `legacy` means the copy failed and the old location is still in use.
 * `agent` (a background agent's process) never migrates, it follows whatever the main process left.
 * `afterCopy(tmp)` is for tests.
 */
export function migrateData({ base = baseDir(), old = oldBase(), agent = false, log = (m) => console.error(`[datadir] ${m}`), afterCopy } = {}) {
  const L = layout(base, old);
  const paths = { root: L.root, dir: L.dir, config: L.config, legacy: false, migrated: false };
  const hasPrev = isDir(L.prevRoot);
  const hasPrevData = hasPrev && isDir(path.join(L.prevRoot, 'Data'));
  const hasOld = isDir(L.oldDir) || existsSync(L.oldConfig);
  // The folder wins when it holds the data; without data it is only a source once (its MOVED.txt says it has been).
  const fromPrev = hasPrevData || (!hasOld && hasPrev && !existsSync(path.join(L.prevRoot, 'MOVED.txt')));
  if (!fromPrev && !hasOld) return paths; // nothing to move from
  // Only the move's own note says Data/ was made by the move: the app opens its logs in Horizon/Data before this
  // runs, so a Data/ without a note is the logs' making and the old place still comes across.
  const moved = existsSync(path.join(L.prevRoot, 'MOVED.txt')) || existsSync(path.join(L.oldDir, 'MOVED.txt'))
    || existsSync(`${L.oldConfig}.moved`);
  if (existsSync(L.dir) && moved) return paths;
  const prevData = path.join(L.prevRoot, 'Data');
  const legacy = fromPrev
    ? { ...paths, dir: prevData, config: path.join(prevData, 'settings.json'), legacy: true }
    : { ...paths, dir: L.oldDir, config: L.oldConfig, legacy: true };
  if (agent) return legacy;
  const from = fromPrev ? L.prevRoot : L.oldDir;
  const to = fromPrev ? L.root : L.dir;
  let tmp = null;
  try {
    if (fromPrev) {
      // The whole folder: copied beside it, checked, then renamed into place in one step — or, if a shell of the
      // new folder is already there, part by part into it (Data/ comes from the copy either way).
      mkdirSync(base, { recursive: true });
      for (const n of readdirSync(base)) {
        const m = TMP_ROOT.exec(n);
        if (m && (Number(m[1]) === process.pid || !alive(Number(m[1])))) rmSync(path.join(base, n), { recursive: true, force: true });
      }
      tmp = path.join(base, `.Horizon-${process.pid}.tmp`);
      mkdirSync(tmp, { mode: 0o700 });
      const files = planRoot(L.prevRoot);
      for (const [src, rel, dir] of files) {
        const dst = path.join(tmp, rel);
        if (dir) mkdirSync(dst, { recursive: true, mode: 0o700 }); else copyOne(src, dst);
      }
      afterCopy?.(tmp);
      verify(files, tmp);
      if (!existsSync(L.root)) renameSync(tmp, L.root);
      else { for (const n of readdirSync(tmp)) mergeMove(path.join(tmp, n), path.join(L.root, n)); rmSync(tmp, { recursive: true, force: true }); }
      tmp = null;
    } else {
      mkdirSync(L.root, { recursive: true });
      for (const n of readdirSync(L.root)) {
        const m = TMP.exec(n);
        if (m && (Number(m[1]) === process.pid || !alive(Number(m[1])))) rmSync(path.join(L.root, n), { recursive: true, force: true });
      }
      tmp = path.join(L.root, `.Data-${process.pid}.tmp`);
      mkdirSync(tmp, { mode: 0o700 });
      const files = plan(L);
      for (const [src, rel, dir] of files) {
        const dst = path.join(tmp, rel);
        if (dir) mkdirSync(dst, { recursive: true, mode: 0o700 }); else copyOne(src, dst);
      }
      afterCopy?.(tmp);
      verify(files, tmp);
      renameSync(tmp, L.dir);
      tmp = null;
    }
  } catch (e) {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    log(`couldn't move data to ${to}, using ${from} for now: ${e.message}`);
    return legacy;
  }
  const models = fromPrev ? path.join(from, 'Data', 'models') : path.join(from, 'models');
  if (isDir(models)) {
    try {
      mkdirSync(L.dir, { recursive: true }); // the folder can be nothing but the model
      renameSync(models, path.join(L.dir, 'models'));
    } catch (e) { log(`left the speech model in ${models} (it downloads again if needed): ${e.message}`); }
  }
  if (isDir(from) || !fromPrev) {
    const note = fromPrev
      ? `Horizon now keeps its data in ${L.root}\n(settings are ${L.config}).\n\nThis folder is the copy from before the move,\nkept in case you go back to an older version. You can delete them.\n`
      : isDir(from)
        ? `Horizon now keeps its data in ${L.dir}\n(settings are ${L.config}).\n\nThis folder and ${L.oldConfig} are the copy from before the move,\nkept in case you go back to an older version. You can delete them.\n`
        : `Horizon now keeps its data in ${L.dir}\n(settings are ${L.config}).\n\n${L.oldConfig} is the copy from before the move,\nkept in case you go back to an older version. You can delete it.\n`;
    // The note marks the move as done (the next run reads it back). Only settings means no folder to hold it:
    // it sits beside them instead.
    const noteAt = isDir(from) ? path.join(from, 'MOVED.txt') : `${L.oldConfig}.moved`;
    try { writeFileSync(noteAt, note); } catch (e) { log(`couldn't write MOVED.txt: ${e.message}`); }
  }
  log(`moved data to ${to}`);
  return { ...paths, migrated: true };
}

const cache = new Map();
/** Paths for the current home (or ROAMIES_DATA_DIR), migrating on first use; resolved once per folder. */
export function dataPaths(env = process.env) {
  const base = baseDir(env);
  if (!cache.has(base)) cache.set(base, migrateData({ base, old: oldBase(env), agent: !!env.ROAMIES_AGENT }));
  return cache.get(base);
}

const here = dataPaths();
export const ROAMIES_DIR = here.root;
export const DATA_DIR = here.dir;
export const CONFIG_PATH = here.config;
