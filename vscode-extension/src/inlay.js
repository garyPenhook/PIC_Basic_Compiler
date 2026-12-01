'use strict';
// Inlay hints: parameter names before the arguments of a call, and, after a debug build, the program words each line
// became (from the listing) at the end of the line, with a routine's total on its first line.

const fs = require('fs');
const path = require('path');
const ws = require('./workspace');
const { code, lower } = require('./scanner');
const { listingFor } = require('./listing');

const DECLARERS = new Set(['sub', 'function', 'proc', 'event', 'interrupt', 'dim', 'const', 'declare', 'extern', 'export']);
const LITERAL_WORDS = new Set(['true', 'false', 'null']);

/** The arguments of the call whose `(` is token `open`: [{ toks, start }] split at commas outside brackets. */
function argsOf(toks, open) {
  const args = [];
  let depth = 0;
  let cur = [];
  for (let i = open + 1; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t === 'punct' && t.text === '(') depth += 1;
    else if (t.t === 'punct' && t.text === ')') {
      if (depth === 0) {
        if (cur.length) args.push(cur);
        return { args, closed: true };
      }
      depth -= 1;
    } else if (t.t === 'punct' && t.text === ',' && depth === 0) {
      args.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length) args.push(cur);
  return { args, closed: false };
}

/** True for an argument that is a bare literal: a number, a string, a character code, True / False, or a negative number. */
function isLiteral(arg) {
  if (arg.length === 1) return arg[0].t === 'number' || arg[0].t === 'string' || (arg[0].t === 'word' && LITERAL_WORDS.has(lower(arg[0])));
  return arg.length === 2 && arg[0].t === 'punct' && (arg[0].text === '-' || arg[0].text === '+') && arg[1].t === 'number';
}

/**
 * Parameter-name hints for calls in lines [from, to]: [{ position, label, kind: 'parameter', paddingRight }].
 * `mode` is 'literals' (only before literal arguments) or 'all'.
 */
function parameterHints(ctx, a, from, to, mode) {
  const out = [];
  const ext = ws.externalSymbols(ctx, a);
  const routines = new Map();
  for (let ln = from; ln <= Math.min(to, a.lines.length - 1); ln += 1) {
    const line = a.lines[ln];
    if (!line || line.raw) continue;
    const toks = code(line);
    for (let i = 0; i + 1 < toks.length; i += 1) {
      const t = toks[i];
      const next = toks[i + 1];
      if (t.t !== 'word' || !(next.t === 'punct' && next.text === '(' && next.s === t.e)) continue;
      const prev = toks[i - 1];
      if (prev && prev.t === 'word' && DECLARERS.has(lower(prev))) continue;
      if (ws.isKeyword(t.text)) continue;
      // The routine named here: the program's own, an included module's, or Module.Name.
      let s;
      if (t.member) {
        const owner = toks[i - 2];
        const m = owner && owner.t === 'word' && ws.moduleNamed(ctx, owner.text, a);
        s = m && m.a.syms.find((x) => x.vis === 'public' && !x.local && x.name.toLowerCase() === t.text.toLowerCase());
        if (s) s = { ...s, file: m.file };
      } else {
        const key = `${t.text.toLowerCase()}@${ws.routineAt(a, ln) ? ws.routineAt(a, ln).line : -1}`;
        if (!routines.has(key)) routines.set(key, ws.lookup(ctx, a, t.text, ln, ext));
        s = routines.get(key);
      }
      if (!s || !['sub', 'function', 'proc'].includes(s.kind)) continue;
      const params = paramNames(s);
      if (!params.length) continue;
      const { args } = argsOf(toks, i + 1);
      args.forEach((arg, n) => {
        if (n >= params.length || !arg.length) return;
        const p = params[n];
        if (mode !== 'all' && !isLiteral(arg)) return;
        const text = arg.map((x) => x.text).join('');
        // Say nothing when the argument already says it: `Foo(count)` for a parameter called count.
        if (text.toLowerCase() === p.toLowerCase() || text.toLowerCase().endsWith('.' + p.toLowerCase())) return;
        if (params.length === 1 && s.name.toLowerCase().endsWith(p.toLowerCase())) return;
        out.push({ position: { line: ln, character: arg[0].s }, label: p + ':', kind: 'parameter', paddingRight: true });
      });
    }
  }
  return out;
}

const paramNames = (s) =>
  (s.params || '')
    .split(',')
    .map((p) => (/^\s*(?:(?:ByRefConst|ByRef|ByVal)\s+)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(p) || [])[1])
    .filter(Boolean);

/** The document as last saved, or null when it has unsaved changes (the listing's line numbers would not match). */
function savedText(ctx) {
  if (!ctx.file) return null;
  let disk;
  try {
    disk = fs.readFileSync(ctx.file, 'utf8');
  } catch {
    return null;
  }
  return disk === ctx.text ? disk : null;
}

const plural = (n) => `${n} word${n === 1 ? '' : 's'}`;

/**
 * Code-size hints from the newest debug-build listing: the words of each line at its end, and a routine's total on its
 * declaration line. [{ position, label, tooltip, kind: 'other', paddingLeft }]. Empty when there is no listing newer
 * than the file, or the document has unsaved changes.
 */
function codeSizeHints(ctx, a, from, to) {
  if (savedText(ctx) === null) return [];
  const isModule = a.syms.some((s) => s.kind === 'module');
  const l = listingFor(ctx.file, isModule, ws.dirNames);
  if (!l) return [];
  const unitNote = l.unit === 2 ? (n) => ` (${n * 2} bytes)` : () => '';
  const when = new Date(l.mtime).toLocaleString();
  const where = path.relative(path.dirname(ctx.file), l.file) || l.file;
  const out = [];
  const routineTotals = new Map();
  for (const r of a.syms) {
    if (!ws.ROUTINES.has(r.kind)) continue;
    let n = 0;
    for (let ln = r.line; ln <= r.endLine; ln += 1) n += l.lines.get(ln + 1) || 0;
    if (n) routineTotals.set(r.line, { n, r });
  }
  for (let ln = from; ln <= Math.min(to, a.src.length - 1); ln += 1) {
    const total = routineTotals.get(ln);
    const n = l.lines.get(ln + 1);
    const end = { line: ln, character: (a.src[ln] || '').length };
    if (total) {
      out.push({
        position: end,
        label: `${plural(total.n)} in all`,
        tooltip: `${total.r.name}: ${plural(total.n)}${unitNote(total.n)} of program memory in all its lines, every copy counted (${where}, built ${when}).`,
        kind: 'other',
        paddingLeft: true,
      });
    } else if (n) {
      out.push({
        position: end,
        label: plural(n),
        tooltip: `Line ${ln + 1} became ${plural(n)}${unitNote(n)} of program memory in the last debug build (${where}, built ${when}).`,
        kind: 'other',
        paddingLeft: true,
      });
    }
  }
  return out;
}

/** Hints for lines [range.start.line, range.end.line]; `opts` = { parameterNames: 'off'|'literals'|'all', codeSize }. */
function inlayHints(ctx, range, opts) {
  const a = ws.analyze(ctx.text);
  const from = range ? range.start.line : 0;
  const to = range ? range.end.line : a.lines.length - 1;
  const out = [];
  const mode = (opts && opts.parameterNames) || 'literals';
  if (mode !== 'off') out.push(...parameterHints(ctx, a, from, to, mode));
  if (!opts || opts.codeSize !== false) out.push(...codeSizeHints(ctx, a, from, to));
  return out.sort((x, y) => x.position.line - y.position.line || x.position.character - y.position.character);
}

module.exports = { inlayHints, parameterHints, codeSizeHints, isLiteral, argsOf };
