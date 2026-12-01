'use strict';
// Running basil for the editors: `basil --check` diagnostics with their help and note lines, one check at a time per
// document, results kept per checking document so two programs that include one module do not wipe each other's
// squiggles, a library module checked through a program that includes it, and `basil --explain CODE`.
// No editor API: the VS Code extension and the language server share it.

const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const ws = require('./workspace');
const { deviceOf } = require('./devicenames');

// file:line:col: error[E-CODE]: message
const RE_DIAG = /^(.+?):(\d+):(\d+): (error|warning)\[([^\]]+)\]: (.*)$/;
// Lines under a diagnostic: `  = help: ...`, `  = note: ...`, or a note with its own place. Echoed source lines are
// indented four spaces, so they never match.
const RE_HELP = /^ {2}= (help|note): (.*)$/;
const RE_NOTE = /^(.+?):(\d+):(\d+): note: (.*)$/;

/** Width of the token the compiler underlines at 0-based `col` of `text` (src/diag.rs token_width). */
function tokenWidth(text, col) {
  const rest = text.slice(col);
  if (!rest) return 0;
  if (rest[0] === '"') {
    const q = rest.indexOf('"', 1);
    return q < 0 ? rest.length : q + 1;
  }
  const m = /^[A-Za-z0-9_$%#.]+/.exec(rest);
  if (!m) return 1;
  const dot = m[0].indexOf('.');
  return dot > 0 && !/^[0-9]/.test(m[0]) ? dot : m[0].length;
}

/**
 * Diagnostics in basil's output, as
 *   { file, range, severity: 'error' | 'warning', code, message, help: [], remarks: [], notes: [{ file, line, character, message }] }
 * `message` is the first line followed by its help and remark lines (`help: ...`), as the editors show it.
 * opts: { cwd (the folder basil ran in), checked (the file basil read), real (the document it stands for),
 *         lineText(file, line) (a source line, for the width of the underline) }
 */
function parseOutput(out, opts) {
  const o = opts || {};
  const cwd = o.cwd || process.cwd();
  const mapFile = (f) => {
    const p = path.resolve(cwd, f);
    return o.checked && p === path.resolve(cwd, o.checked) ? o.real : p;
  };
  const diags = [];
  let last = null;
  for (const raw of String(out).split(/\r?\n/)) {
    const h = last && RE_HELP.exec(raw);
    if (h) {
      (h[1] === 'help' ? last.help : last.remarks).push(h[2]);
      last.message += `\n${h[1]}: ${h[2]}`;
      continue;
    }
    const n = last && RE_NOTE.exec(raw);
    if (n) {
      last.notes.push({ file: mapFile(n[1]), line: Math.max(0, +n[2] - 1), character: Math.max(0, +n[3] - 1), message: n[4] });
      continue;
    }
    const m = RE_DIAG.exec(raw);
    if (!m) continue;
    const file = mapFile(m[1]);
    const line = Math.max(0, +m[2] - 1);
    const col = Math.max(0, +m[3] - 1);
    const text = (o.lineText && o.lineText(file, line)) || '';
    const width = Math.max(1, tokenWidth(text, col));
    last = {
      file, severity: m[4], code: m[5], message: m[6], help: [], remarks: [], notes: [],
      range: { start: { line, character: col }, end: { line, character: col + width } },
    };
    diags.push(last);
  }
  return diags;
}

/**
 * Diagnostics kept per checking document ("owner") and merged per file, so a module two open programs include shows
 * the problems both found, and a file one check stops reporting is cleared. `publish(file, diags)` is called for every
 * file whose merged list changed.
 */
class DiagnosticStore {
  constructor(publish) {
    this.publish = publish;
    this.byOwner = new Map(); // owner -> Map(file -> diags)
  }
  merged(file) {
    const out = [];
    const seen = new Set();
    for (const files of this.byOwner.values()) {
      for (const d of files.get(file) || []) {
        const key = `${d.range.start.line}:${d.range.start.character}:${d.code}:${d.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(d);
        }
      }
    }
    return out;
  }
  /**
   * Replaces what `owner` reported with `byFile` (Map of file -> diags; a file with an empty list is cleared). When the
   * owner reports on its own file (its own check), what other checks said about that file earlier is dropped: they
   * read an older version of it (a module fixed and saved while the programs that include it were last checked before).
   */
  set(owner, byFile) {
    const before = this.byOwner.get(owner) || new Map();
    const files = new Set([...before.keys(), ...byFile.keys()]);
    const kept = new Map([...byFile].filter(([, d]) => d.length));
    if (kept.size) this.byOwner.set(owner, kept);
    else this.byOwner.delete(owner);
    if (byFile.has(owner)) {
      for (const [o, map] of this.byOwner) {
        if (o === owner || !map.has(owner)) continue;
        map.delete(owner);
        if (!map.size) this.byOwner.delete(o);
      }
    }
    for (const f of files) this.publish(f, this.merged(f));
  }
  clear(owner) {
    this.set(owner, new Map());
  }
}

/** Runs basil with `args` in `cwd`: { code, out, missing, timedOut }. */
function runBasil(exe, args, cwd, timeout) {
  return new Promise((resolve) => {
    cp.execFile(exe, args, { cwd, timeout: timeout || 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        out: `${stdout || ''}\n${stderr || ''}`,
        missing: !!err && err.code === 'ENOENT',
        timedOut: !!err && !!err.killed,
      });
    });
  });
}

const explained = new Map(); // compiler + code -> Promise<string | null>

/** `basil --explain CODE`: the code's meaning and, for the common ones, an example with its fix. Null when unknown. */
function explain(compilerPath, code) {
  const exe = compilerPath || 'basil';
  const key = `${exe}\0${code}`;
  if (!explained.has(key)) {
    const p = runBasil(exe, ['--explain', code], process.cwd(), 10000).then((r) => {
      const text = r.code === 0 && r.out.trim() ? r.out.trim() : null;
      if (text === null) explained.delete(key); // basil missing or the code unknown: ask again next time
      return text;
    });
    explained.set(key, p);
  }
  return explained.get(key);
}

const isModuleText = (text) => ws.analyze(text).syms.some((s) => s.kind === 'module');

/** Diagnostics grouped by file, with `file` itself always present (an empty list clears it). */
function byFileOf(file, diags) {
  const byFile = new Map([[file, []]]);
  for (const d of diags) {
    if (!byFile.has(d.file)) byFile.set(d.file, []);
    byFile.get(d.file).push(d);
  }
  return byFile;
}

/**
 * A program that includes the module `file`, to check the module through: an open document first, then a program
 * beside the module, or above it when the module is in a `lib` folder. Null when there is none.
 */
function includingProgram(ctx, openFiles) {
  const stem = path.basename(ctx.file).replace(/\.bas$/i, '').toLowerCase();
  const target = path.resolve(ctx.file);
  const dir = path.dirname(ctx.file);
  const cands = [...(openFiles || [])];
  const besides = [dir];
  if (path.basename(dir).toLowerCase() === 'lib') besides.push(path.dirname(dir));
  // Hidden files are skipped: a program being checked as it is typed has a temporary copy `.name.<tag>-<pid>-tmp.bas`.
  for (const d of besides) for (const f of ws.dirNames(d)) if (/\.bas$/i.test(f) && !f.startsWith('.')) cands.push(path.join(d, f));
  for (const f of cands) {
    if (path.resolve(f) === target) continue;
    const a = ws.fileAnalysis(f, ctx.openText);
    if (!a || !deviceOf(a.lines)) continue;
    const inc = a.includes.find((i) => i.name.replace(/\.bas$/i, '').toLowerCase() === stem);
    if (!inc) continue;
    const resolved = ws.resolveInclude({ ...ctx, file: f }, f, inc.name);
    if (resolved && path.resolve(resolved) === target) return f;
  }
  return null;
}

/**
 * Runs `basil --check` for documents, one check at a time per document (a request while one runs queues one more),
 * and hands the results to a DiagnosticStore. opts:
 *   settings()            { compilerPath, compilerArgs, diagnostics: 'off' | 'onSave' | 'onType' | 'onChange', checkModules }
 *   context(file)         the workspace context of a document (see workspace.js)
 *   openFiles()           paths of the open documents
 *   store                 a DiagnosticStore
 *   tmpTag                part of the temporary file name ('picbasic' or 'zed')
 *   onMissing(exe)        basil could not be started
 *   onDone(file)          a check finished (for status displays)
 */
class Checker {
  constructor(opts) {
    this.o = opts;
    this.state = new Map(); // file -> { running, again }
    this.timers = new Map();
    this.gen = new Map(); // file -> generation, bumped when the document closes, so a late result is dropped
    this.tmps = new Set(); // temporary copies being checked, removed by cleanup() if the editor quits meanwhile
  }

  /** Removes the temporary copies of checks still running (the editor is quitting). */
  cleanup() {
    for (const t of this.tmps) fs.rmSync(t, { force: true });
    this.tmps.clear();
  }

  /** Checks `file` now (opened or saved), or after a pause in typing (`typing`), as the settings allow. */
  request(file, typing) {
    const s = this.o.settings();
    if (!file || s.diagnostics === 'off') return;
    if (typing) {
      if (s.diagnostics !== 'onType' && s.diagnostics !== 'onChange') return;
      clearTimeout(this.timers.get(file));
      this.timers.set(file, setTimeout(() => {
        this.timers.delete(file);
        this.run(file, true);
      }, 700));
      return;
    }
    clearTimeout(this.timers.get(file));
    this.timers.delete(file);
    this.run(file, false);
  }

  /** Forgets a closed document: its pending check and what it reported. */
  forget(file) {
    clearTimeout(this.timers.get(file));
    this.timers.delete(file);
    const st = this.state.get(file);
    if (st) st.again = null;
    this.gen.set(file, (this.gen.get(file) || 0) + 1);
    this.o.store.clear(file);
  }

  run(file, typing) {
    let st = this.state.get(file);
    if (!st) this.state.set(file, (st = { running: false, again: null }));
    if (st.running) {
      st.again = typing;
      return;
    }
    st.running = true;
    this.once(file, typing)
      .catch(() => {})
      .then(() => {
        st.running = false;
        const again = st.again;
        st.again = null;
        if (again !== null) this.run(file, again);
        if (this.o.onDone) this.o.onDone(file);
      });
  }

  async once(file, typing) {
    const gen = this.gen.get(file) || 0;
    const store = { set: (owner, byFile) => (this.gen.get(file) || 0) === gen && this.o.store.set(owner, byFile) };
    const s = this.o.settings();
    const ctx = this.o.context(file);
    const text = ctx.text;
    if (text === null || text === undefined) return;
    const exe = s.compilerPath || 'basil';
    const lineText = (f, ln) => {
      const t = ws.textOf(f, ctx.openText);
      return t === null ? '' : t.split(/\r?\n/)[ln] || '';
    };
    if (isModuleText(text)) {
      // A module has no Device: checked alone every register is undeclared. Check a program that includes it, and keep
      // what is reported in the module (the program's own problems are its own document's business). basil reads the
      // module from disk, so it is checked when opened and saved, not while it is typed: the saved file's problems at
      // the saved lines would be put on the edited text.
      if (typing) return;
      const prog = s.checkModules === false ? null : includingProgram(ctx, this.o.openFiles());
      if (!prog) {
        store.set(file, new Map([[file, []]]));
        return;
      }
      const r = await runBasil(exe, ['--check', ...(s.compilerArgs || []), prog], path.dirname(prog));
      if (r.missing) return this.missing(exe, file, store);
      if (r.timedOut) return;
      const all = parseOutput(r.out, { cwd: path.dirname(prog), lineText });
      const diags = all.filter((d) => path.resolve(d.file) === path.resolve(file)).map((d) => ({ ...d, via: prog }));
      store.set(file, new Map([[file, diags]]));
      // The run is also the program's own check when the program is open and saved: what it reported for the module
      // before this change would otherwise stay until the program is checked again.
      if (this.o.openFiles().includes(prog) && ws.textOf(prog, ctx.openText) === ws.textOf(prog)) this.o.store.set(prog, byFileOf(prog, all));
      return;
    }
    let target = file;
    let tmp = null;
    if (typing) {
      // A temporary copy beside the file keeps relative Includes and the lib/devices search working. The process id
      // keeps two editor windows checking the same file apart; within one, checks of a file run one at a time.
      tmp = path.join(path.dirname(file), `.${path.basename(file).replace(/\.bas$/i, '')}.${this.o.tmpTag || 'basil'}-${process.pid}-tmp.bas`);
      try {
        fs.writeFileSync(tmp, text);
      } catch {
        return;
      }
      this.tmps.add(tmp);
      target = tmp;
    }
    let r;
    try {
      r = await runBasil(exe, ['--check', ...(s.compilerArgs || []), target], path.dirname(file));
    } finally {
      // Gone before the results are shown, so nothing (a file watcher, git) sees it for longer than the check.
      if (tmp) {
        fs.rmSync(tmp, { force: true });
        this.tmps.delete(tmp);
      }
    }
    if (r.missing) return this.missing(exe, file, store);
    if (r.timedOut) return;
    const byFile = byFileOf(file, parseOutput(r.out, { cwd: path.dirname(file), checked: target, real: file, lineText }));
    store.set(file, byFile);
    // Open modules checked through this program: their problems come from this run too, so they cannot go stale.
    if ((this.gen.get(file) || 0) === gen) this.syncModules(file, byFile);
  }

  /** Gives each open, saved module whose checking program is `prog` what this run of `prog` found in it. */
  syncModules(prog, byFile) {
    const open = this.o.openFiles();
    for (const m of open) {
      if (m === prog) continue;
      const mctx = this.o.context(m);
      if (!mctx.text || !isModuleText(mctx.text) || this.o.settings().checkModules === false) continue;
      if (mctx.text !== ws.textOf(m)) continue; // unsaved edits: the run read the saved module
      if (includingProgram(mctx, open) !== prog) continue;
      this.o.store.set(m, new Map([[m, (byFile.get(m) || []).map((d) => ({ ...d, via: prog }))]]));
    }
  }

  missing(exe, file, store) {
    (store || this.o.store).set(file, new Map());
    if (!this.warned) {
      this.warned = true;
      if (this.o.onMissing) this.o.onMissing(exe);
    }
  }
}

module.exports = { RE_DIAG, tokenWidth, parseOutput, DiagnosticStore, Checker, runBasil, explain, includingProgram, isModuleText };
