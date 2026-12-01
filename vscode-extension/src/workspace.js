'use strict';
// What a document can see: its own declarations, the modules it includes, the library, the project's other files
// and the registers of its device. No editor API: the VS Code extension and the language server (basil-lsp) share it.
//
// A context `ctx` describes one document:
//   { file, text, folders, settings: { compilerPath, compilerArgs, devicesPath }, openText(file) }
// `file` is an absolute path ('' for an unsaved document), `folders` the workspace folders, and `openText(file)` the
// unsaved text of another open document (undefined when it is not open).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { scan, code, lower } = require('./scanner');
const { parseSymbols, parseIncludes } = require('./symbols');
const { deviceOf, loadInfo, loadNames, devicesAbove } = require('./devicenames');
const { KEYWORDS } = require('./keywords');
const { PARAM } = require('./hoverdocs');

const ROUTINES = new Set(['sub', 'function', 'proc', 'interrupt', 'event']);

// --- analysis of a text, memoised -------------------------------------------------------------

const memo = new Map(); // text -> analysis, most recently used last

/** Lines, declarations and includes of `text`: { text, src, lines, syms, includes }. */
function analyze(text) {
  let a = memo.get(text);
  if (a) {
    memo.delete(text);
    memo.set(text, a);
    return a;
  }
  const lines = scan(text);
  a = { text, src: text.split(/\r?\n/), lines, syms: parseSymbols(text, lines), includes: parseIncludes(text, lines) };
  memo.set(text, a);
  if (memo.size > 32) memo.delete(memo.keys().next().value);
  return a;
}

// --- files ------------------------------------------------------------------------------------------

const disk = new Map(); // path -> { mtime, size, text, a }

function statOf(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}
const isDir = (p) => !!p && (statOf(p) || { isDirectory: () => false }).isDirectory();

/** The cache record of a file on disk: { text, a? }, refreshed when its modification time or size changes. */
function diskRecord(file) {
  const st = statOf(file);
  if (!st || !st.isFile()) return null;
  const hit = disk.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const rec = { mtime: st.mtimeMs, size: st.size, text, a: null };
  disk.set(file, rec);
  return rec;
}

/** The text of `file`: the open document's when it is open, else the file's (cached by modification time). */
function textOf(file, openText) {
  const open = openText && openText(file);
  if (open !== undefined && open !== null) return open;
  const rec = diskRecord(file);
  return rec ? rec.text : null;
}

/** The analysis of `file`: of the open document's text when it is open, else of the file (cached with it). */
function fileAnalysis(file, openText) {
  const open = openText && openText(file);
  if (open !== undefined && open !== null) return analyze(open);
  const rec = diskRecord(file);
  if (!rec) return null;
  if (!rec.a) {
    const lines = scan(rec.text);
    rec.a = { text: rec.text, src: rec.text.split(/\r?\n/), lines, syms: parseSymbols(rec.text, lines), includes: parseIncludes(rec.text, lines) };
  }
  return rec.a;
}

const dirCache = new Map(); // dir -> { at, names }
/** File names in `dir` (cached for two seconds), or [] when it cannot be read. */
function dirNames(dir) {
  const hit = dirCache.get(dir);
  if (hit && Date.now() - hit.at < 2000) return hit.names;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* missing or unreadable */
  }
  dirCache.set(dir, { at: Date.now(), names });
  return names;
}

/** The nearest folder called `name` in the folder of `file` or above it (basil's own search), or ''. */
function nearest(file, name) {
  if (!file) return '';
  for (let d = path.dirname(file); ; d = path.dirname(d)) {
    const c = path.join(d, name);
    if (isDir(c)) return c;
    if (path.dirname(d) === d) return '';
  }
}

/** Values of a repeatable option in the compiler arguments: `-L DIR`, `--devices DIR`. */
function argValues(args, flag) {
  const out = [];
  (args || []).forEach((a, i) => {
    if (a === flag && typeof args[i + 1] === 'string') out.push(args[i + 1]);
  });
  return out;
}

const exeCache = new Map(); // compiler setting + PATH -> { at, found }
/** The compiler as a real path ('' when not found): `basil` is looked up on PATH like a shell would. */
function compilerExe(compilerPath) {
  const exe = compilerPath || 'basil';
  const key = exe + '\0' + (process.env.PATH || '');
  const hit = exeCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.found;
  let found = '';
  const tryPath = (p) => {
    const st = statOf(p);
    if (st && st.isFile()) {
      try {
        found = fs.realpathSync(p);
      } catch {
        found = p;
      }
      return true;
    }
    return false;
  };
  if (path.isAbsolute(exe) || exe.includes('/') || exe.includes('\\')) tryPath(path.resolve(exe));
  else {
    const exts = process.platform === 'win32' ? ['.exe', ''] : [''];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (dir && exts.some((x) => tryPath(path.join(dir, exe + x)))) break;
    }
  }
  exeCache.set(key, { at: Date.now(), found });
  return found;
}

let embedded = { at: 0, dirs: null };
/**
 * The library and device folders built into basil, which it writes to `~/.cache/basil/<hash>/` and searches last.
 * The newest complete copy is taken: it belongs to the compiler run most recently for the first time.
 */
function embeddedDirs() {
  if (Date.now() - embedded.at < 60000) return embedded.dirs;
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'basil');
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    /* no cache yet */
  }
  for (const h of names) {
    const st = statOf(path.join(base, h, 'complete'));
    if (st && (!best || st.mtimeMs > best.t)) best = { t: st.mtimeMs, dir: path.join(base, h) };
  }
  embedded = { at: Date.now(), dirs: best && { lib: path.join(best.dir, 'lib'), devices: path.join(best.dir, 'devices'), root: best.dir } };
  return embedded.dirs;
}

/** True when `file` is one of the compiler's own cached copies (never a file to edit). */
function isEmbedded(file) {
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'basil') + path.sep;
  return !!file && file.startsWith(base);
}

const settingsOf = (ctx) => ctx.settings || {};

/**
 * Library folders for `ctx.file`, in basil's order (`-L` folders, the nearest `lib`, the built-in library), with the
 * workspace's `lib` folders and the one beside a development build of the compiler before the built-in one.
 */
function libDirs(ctx) {
  const dirs = [];
  const add = (d) => {
    if (d && !dirs.includes(d) && isDir(d)) dirs.push(d);
  };
  const base = ctx.file ? path.dirname(ctx.file) : (ctx.folders || [])[0] || process.cwd();
  for (const d of argValues(settingsOf(ctx).compilerArgs, '-L')) add(path.resolve(base, d));
  add(nearest(ctx.file, 'lib'));
  for (const f of ctx.folders || []) add(path.join(f, 'lib'));
  const exe = compilerExe(settingsOf(ctx).compilerPath);
  if (exe) add(nearest(exe, 'lib'));
  const emb = embeddedDirs();
  if (emb) add(emb.lib);
  return dirs;
}

/** Folders that may hold the device descriptions, best first (the `devicesPath` setting, then basil's search). */
function deviceDirs(ctx) {
  const dirs = [];
  const s = settingsOf(ctx);
  if (s.devicesPath) dirs.push(s.devicesPath);
  const base = ctx.file ? path.dirname(ctx.file) : (ctx.folders || [])[0] || process.cwd();
  for (const d of argValues(s.compilerArgs, '--devices')) dirs.push(path.resolve(base, d));
  if (ctx.file) dirs.push(...devicesAbove(path.dirname(ctx.file)));
  for (const f of ctx.folders || []) dirs.push(...devicesAbove(f));
  const exe = compilerExe(s.compilerPath);
  if (exe) dirs.push(...devicesAbove(path.dirname(exe)));
  const emb = embeddedDirs();
  if (emb) dirs.push(emb.devices);
  return [...new Set(dirs)];
}

/** Registers, bits and configuration fields of the document's `Device`, or null. */
function deviceInfo(ctx, a) {
  const device = deviceOf((a || analyze(ctx.text)).lines);
  return device ? loadInfo(device, deviceDirs(ctx)) : null;
}

/** Lower-case to canonical register and bit names of the document's `Device`, or undefined. */
function deviceNames(ctx, a) {
  const device = deviceOf((a || analyze(ctx.text)).lines);
  return (device && loadNames(device, deviceDirs(ctx))) || undefined;
}

/** Every library module visible from `ctx`: [{ name, file }], the first folder winning for a name. */
function libModules(ctx) {
  const seen = new Map();
  for (const d of libDirs(ctx)) {
    for (const f of dirNames(d).slice().sort()) {
      if (!/\.bas$/i.test(f) || f.startsWith('.')) continue;
      const name = f.slice(0, -4);
      if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), { name, file: path.join(d, f) });
    }
  }
  return [...seen.values()];
}

/** The file `Include "name"` in `from` reads: beside `from` first, then the library folders. Case is not checked. */
function resolveInclude(ctx, from, name) {
  const want = name.toLowerCase().replace(/\.bas$/i, '') + '.bas';
  const inDir = (dir) => {
    const hit = dirNames(dir).find((n) => n.toLowerCase() === want);
    return hit ? path.join(dir, hit) : null;
  };
  if (from) {
    const beside = inDir(path.dirname(from));
    if (beside && path.resolve(beside) !== path.resolve(from)) return beside;
  }
  for (const d of libDirs(from === ctx.file ? ctx : { ...ctx, file: from })) {
    const hit = inDir(d);
    if (hit) return hit;
  }
  return null;
}

// --- symbols ----------------------------------------------------------------------------------------

/** The module name declared by an analysis (`Module Name`), or ''. */
const moduleName = (a) => (a.syms.find((s) => s.kind === 'module') || {}).name || '';

/**
 * Public declarations visible from the document: those of the modules it includes (`included: true`), then those of
 * every other library module. [{ ...symbol, file, module, included }]
 */
function externalSymbols(ctx, a) {
  a = a || analyze(ctx.text);
  const out = [];
  const seen = new Set();
  const addFile = (file, included) => {
    if (!file || seen.has(file) || (ctx.file && path.resolve(file) === path.resolve(ctx.file))) return;
    seen.add(file);
    const fa = fileAnalysis(file, ctx.openText);
    if (!fa) return;
    const mod = moduleName(fa);
    for (const s of fa.syms) if (s.vis === 'public' && !s.local) out.push({ ...s, file, module: mod, included });
  };
  for (const inc of a.includes) addFile(resolveInclude(ctx, ctx.file, inc.name), true);
  for (const m of libModules(ctx)) addFile(m.file, false);
  return out;
}

/** The module called `name` visible from the document: { file, a, mod } or null. Included modules come first. */
function moduleNamed(ctx, name, a) {
  a = a || analyze(ctx.text);
  const low = name.toLowerCase();
  const files = a.includes.map((i) => resolveInclude(ctx, ctx.file, i.name)).filter(Boolean).concat(libModules(ctx).map((m) => m.file));
  for (const f of files) {
    const fa = fileAnalysis(f, ctx.openText);
    const mod = fa && fa.syms.find((s) => s.kind === 'module' && s.name.toLowerCase() === low);
    if (mod) return { file: f, a: fa, mod };
  }
  return null;
}

/** The routine (sub, function, proc, interrupt, event) whose body holds `line`, or undefined. */
function routineAt(a, line) {
  return a.syms.filter((s) => ROUTINES.has(s.kind) && s.line <= line && line <= s.endLine).pop();
}

/** Parameters of routine `r` with their places: [{ name, mode, type, line, col }]. */
function paramDecls(a, r) {
  if (!r || r.paramsAt === undefined || r.paramsAt < 0) return [];
  const text = a.src[r.line] || '';
  const out = [];
  const push = (s, e) => {
    const part = text.slice(s, e);
    const m = PARAM.exec(part);
    if (!m) return;
    const at = part.search(new RegExp(`(^|[^A-Za-z0-9_])${m[2]}(?![A-Za-z0-9_])`, 'i'));
    const col = s + at + (at > 0 || /[^A-Za-z0-9_]/.test(part[0] || '') ? 1 : 0);
    out.push({ name: m[2], mode: m[1] || '', type: m[4] || '', array: !!m[3], def: m[5] || '', line: r.line, col });
  };
  let depth = 0;
  let start = r.paramsAt;
  let inStr = false;
  for (let i = r.paramsAt; i <= text.length; i += 1) {
    const c = text[i];
    if (i === text.length) {
      push(start, i);
      break;
    }
    if (c === '"') inStr = !inStr;
    if (inStr) continue;
    if (c === '(') depth += 1;
    else if (c === ')') {
      if (depth === 0) {
        push(start, i);
        break;
      }
      depth -= 1;
    } else if (c === ',' && depth === 0) {
      push(start, i);
      start = i + 1;
    }
  }
  return out;
}

/**
 * What `name` at `line` of the document refers to, by the scope rules of the language: a parameter or local of the
 * routine around the line, then a declaration of the file, then a public declaration of an included module, then of
 * any library module. Returns a symbol with `file` and one of `scope`: param | local | global | external; or null.
 */
function lookup(ctx, a, name, line, ext) {
  const low = name.toLowerCase();
  const r = routineAt(a, line);
  if (r) {
    const p = paramDecls(a, r).find((x) => x.name.toLowerCase() === low);
    if (p) return { ...p, kind: 'param', scope: 'param', routine: r, file: ctx.file, own: true };
    const l = a.syms.find((s) => s.local && s.line > r.line && s.line <= r.endLine && s.name.toLowerCase() === low);
    if (l) return { ...l, scope: 'local', routine: r, file: ctx.file, own: true };
  }
  const g = a.syms.find((s) => !s.local && s.name.toLowerCase() === low);
  if (g) return { ...g, scope: 'global', file: ctx.file, own: true };
  ext = ext || externalSymbols(ctx, a);
  const e = ext.find((s) => s.included && s.name.toLowerCase() === low) || ext.find((s) => s.name.toLowerCase() === low);
  return e ? { ...e, scope: 'external' } : null;
}

/** A structure named `name` (own or external): { struct, file } or null. */
function structureNamed(ctx, a, name, ext) {
  const low = String(name || '').replace(/\s*\(.*$/, '').toLowerCase();
  const own = a.syms.find((s) => s.kind === 'structure' && s.name.toLowerCase() === low);
  if (own) return { struct: own, file: ctx.file };
  const e = (ext || externalSymbols(ctx, a)).find((s) => s.kind === 'structure' && s.name.toLowerCase() === low);
  return e ? { struct: e, file: e.file } : null;
}

// --- the project's files ----------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', 'output', 'grammars', '__pycache__']);
let listing = { key: '', at: 0, files: [] };

/** Every `.bas` file of the workspace folders (or the document's folder when there are none), at most 5000. */
function projectFiles(ctx) {
  const roots = (ctx.folders && ctx.folders.length ? ctx.folders : ctx.file ? [path.dirname(ctx.file)] : []).slice();
  const key = roots.join('\0');
  if (listing.key === key && Date.now() - listing.at < 3000) return listing.files;
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= 5000 || depth > 12) return;
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && ctx.folders && ctx.folders.length) walk(p, depth + 1);
      } else if (/\.bas$/i.test(e.name)) out.push(p);
    }
  };
  for (const r of roots) walk(r, 0);
  listing = { key, at: Date.now(), files: out };
  return out;
}

/** True when `file` is inside one of the workspace folders. */
function inWorkspace(ctx, file) {
  const f = path.resolve(file);
  return (ctx.folders || []).some((d) => f === path.resolve(d) || f.startsWith(path.resolve(d) + path.sep));
}

/** Word tokens of an analysis, line by line, that are BASIC code (not Asm, comments, strings or # lines). */
function* wordTokens(a, from, to) {
  const last = Math.min(a.lines.length - 1, to === undefined ? a.lines.length - 1 : to);
  for (let ln = Math.max(0, from || 0); ln <= last; ln += 1) {
    const line = a.lines[ln];
    if (line.raw) continue;
    const toks = code(line);
    for (let i = 0; i < toks.length; i += 1) if (toks[i].t === 'word') yield { tok: toks[i], toks, i, line: ln };
  }
}

/** The word token at `pos`, with the token before it when it is a member (`owner.word`): { tok, owner, toks, i } or null. */
function wordAt(a, pos) {
  const line = a.lines[pos.line];
  if (!line || line.raw) return null;
  const toks = code(line);
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t === 'word' && t.s <= pos.character && pos.character <= t.e) {
      const owner = t.member && toks[i - 2] && toks[i - 2].t === 'word' ? toks[i - 2] : null;
      return { tok: t, owner, toks, i };
    }
  }
  return null;
}

const isKeyword = (w) => KEYWORDS.has(String(w).toLowerCase());

module.exports = {
  ROUTINES, analyze, textOf, fileAnalysis, dirNames, nearest, argValues, compilerExe, embeddedDirs, isEmbedded, libDirs, deviceDirs,
  deviceInfo, deviceNames, libModules, resolveInclude, moduleName, externalSymbols, moduleNamed, routineAt, paramDecls,
  lookup, structureNamed, projectFiles, inWorkspace, wordTokens, wordAt, isKeyword, lower,
};
