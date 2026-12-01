'use strict';
// Quick fixes for basil's diagnostics, made from the compiler's own suggestions (its `help:` lines and a few messages),
// so a fix never says more than basil did. test.js checks that the compiler still words them as matched here.
// Pure: [{ title, edits: [{ range, newText }], isPreferred }] with 0-based { line, character } positions.

const ws = require('./workspace');
const { code, lower } = require('./scanner');
const { KEYWORDS } = require('./keywords');

const rng = (line, s, e) => ({ start: { line, character: s }, end: { line, character: e } });
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isPunct = (t, ch) => !!t && t.t === 'punct' && t.text === ch;

/** The `help:` lines of a diagnostic message (the extensions append them to the message). */
const helpLines = (message) => String(message).split('\n').filter((l) => l.startsWith('help: ')).map((l) => l.slice(6));
const firstLine = (message) => String(message).split('\n')[0];
const ticks = (s) => [...String(s).matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/** The range of the name the diagnostic is about: the word at its column, else the first `name` of the message on the line. */
function wrongName(a, diag) {
  const ln = diag.range.start.line;
  const col = diag.range.start.character;
  const line = a.lines[ln];
  if (!line) return null;
  const tok = line.tokens.find((t) => t.t === 'word' && t.s === col);
  if (tok && !KEYWORDS.has(tok.text.toLowerCase())) return rng(ln, tok.s, tok.e);
  const text = a.src[ln] || '';
  for (const name of ticks(firstLine(diag.message))) {
    const re = new RegExp(`(^|[^A-Za-z0-9_])(${esc(name)})(?![A-Za-z0-9_])`, 'i');
    const m = re.exec(text.slice(col));
    if (m) {
      const s = col + m.index + m[1].length;
      return rng(ln, s, s + m[2].length);
    }
  }
  return null;
}

/**
 * The line after which an `Include` goes: after the last header (Program/Module, Device, Clock, Config, CFile, EData,
 * Declare X = ...) or Include line, before the first declaration or statement, and after an #if ... #endif block
 * holding headers rather than inside it: { line, first } where `first` is the first line of that statement (for its
 * indentation; a header continued with `_` ends lines later). line -1: before the first line.
 */
function includeAnchor(a) {
  let anchor = -1;
  let first = -1;
  let depth = 0;
  let blockHasHeader = false;
  for (let ln = 0; ln < a.lines.length; ln += 1) {
    const line = a.lines[ln];
    if (line.raw || line.inComment) continue;
    const toks = code(line);
    if (!toks.length) continue;
    if (toks[0].t === 'pp') {
      const d = ((/^\s*#(\w+)/.exec(line.text) || [])[1] || '').toLowerCase();
      if (d === 'if' || d === 'ifdef' || d === 'ifndef') {
        if (depth === 0) blockHasHeader = false;
        depth += 1;
      } else if (d === 'endif' && depth > 0) {
        depth -= 1;
        if (depth === 0 && blockHasHeader) anchor = first = ln;
      }
      continue;
    }
    const w = lower(toks[0]);
    const w2 = lower(toks[1]);
    const header =
      ['program', 'module', 'device', 'clock', 'config', 'include'].includes(w) ||
      (w === 'declare' && !['sub', 'function', 'proc'].includes(w2)) ||
      ((w === 'cfile' || w === 'edata') && toks[1] && !isPunct(toks[1], '='));
    if (!header) break;
    // A header continued on the next lines (`_` at the end) ends where the continuation does.
    let end = ln;
    const continues = (l) => {
      const t = code(l);
      const last = t[t.length - 1];
      return !!last && last.text === '_';
    };
    while (end + 1 < a.lines.length && continues(a.lines[end])) end += 1;
    if (depth === 0) {
      anchor = end;
      first = ln;
    } else blockHasHeader = true;
    ln = end;
  }
  return { line: anchor, first };
}

/** The edit that adds `Include "name"` in the header. */
function includeEdit(a, name) {
  const { line: anchor, first } = includeAnchor(a);
  const head = a.src[first] || '';
  const textLine = `${/^\s*(program|module)\b/i.test(head) ? '' : /^[ \t]*/.exec(head)[0]}Include "${name}"`;
  if (anchor + 1 < a.src.length) return { range: rng(anchor + 1, 0, 0), newText: textLine + '\n' };
  const end = (a.src[anchor] || '').length;
  return { range: rng(anchor, end, end), newText: '\n' + textLine };
}

/** The condition of the If / ElseIf / While / Until statement around column `col` of a line: { s, e, toks } or null. */
function conditionAround(toks, col) {
  let kw = -1;
  for (let i = 0; i < toks.length && toks[i].s <= col; i += 1) {
    if (toks[i].t === 'word' && ['if', 'elseif', 'while', 'until'].includes(lower(toks[i]))) kw = i;
    if (isPunct(toks[i], ':')) kw = -1;
  }
  if (kw < 0 || !toks[kw + 1]) return null;
  let end = kw + 1;
  while (end + 1 < toks.length && !isPunct(toks[end + 1], ':') && !['then', 'goto', 'gosub'].includes(lower(toks[end + 1]))) end += 1;
  const cond = toks.slice(kw + 1, end + 1);
  if (!cond.length || col < cond[0].s || col > cond[cond.length - 1].e) return null;
  return { s: cond[0].s, e: cond[cond.length - 1].e, toks: cond };
}

/** True when tokens form one operand: `x`, `PORTB.0`, `p.X`, `F(1, 2)`, `a(i)`, which needs no brackets before `<> 0`. */
function isAtom(toks) {
  let i = 0;
  if (!toks[i] || toks[i].t !== 'word') return toks.length === 1;
  i += 1;
  while (i < toks.length) {
    if (isPunct(toks[i], '.') && toks[i + 1] && (toks[i + 1].t === 'word' || toks[i + 1].t === 'number')) i += 2;
    else if (isPunct(toks[i], '(')) {
      let depth = 0;
      for (; i < toks.length; i += 1) {
        if (isPunct(toks[i], '(')) depth += 1;
        else if (isPunct(toks[i], ')') && --depth === 0) break;
      }
      if (depth !== 0) return false;
      i += 1;
    } else return false;
  }
  return true;
}

/** The value of the assignment around column `col`: { s, e } (from after `=` to the end of the statement) or null. */
function assignedValue(toks, col) {
  let start = 0;
  for (let i = 0; i < toks.length && toks[i].s <= col; i += 1) if (isPunct(toks[i], ':')) start = i + 1;
  let eq = -1;
  let depth = 0;
  let end = toks.length;
  for (let i = start; i < toks.length; i += 1) {
    const t = toks[i];
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) depth -= 1;
    else if (depth === 0 && isPunct(t, ':')) {
      end = i;
      break;
    } else if (depth === 0 && t.t === 'word' && ['to', 'step', 'then', 'else'].includes(lower(t))) {
      end = i;
      break;
    } else if (depth === 0 && isPunct(t, '=') && eq < 0 && t.s < col) eq = i;
  }
  if (eq < 0 || eq + 1 >= end) return null;
  const s = toks[eq + 1].s;
  const e = toks[end - 1].e;
  return col >= s && col <= e ? { s, e } : null;
}

/** Quick fixes for one diagnostic { range, code, message } of the document `text`. */
function quickFixes(text, diag) {
  const a = ws.analyze(text);
  const out = [];
  const ln = diag.range.start.line;
  const col = diag.range.start.character;
  const lineText = a.src[ln] || '';
  const toks = a.lines[ln] ? code(a.lines[ln]) : [];
  const first = firstLine(diag.message);
  const helps = helpLines(diag.message);

  for (const h of helps) {
    let m;
    if ((m = /^did you mean (.+)\?$/.exec(h))) {
      const r = wrongName(a, diag);
      const names = ticks(m[1]);
      if (r) for (const n of names) out.push({ title: `Change to \`${n}\``, edits: [{ range: r, newText: n }], isPreferred: names.length === 1 });
    } else if ((m = /add `Include "([^"]+)"`/.exec(h))) {
      // handled below with the message form
    } else if ((m = /^write `(.+?)` here to close the `(.+?)`$/.exec(h))) {
      const closer = m[1];
      const found = ticks(first)[0];
      const native = /is written `/.test(first);
      const fm = found && new RegExp('^' + found.split(/\s+/).map(esc).join('\\s+') + '(?![A-Za-z0-9_])', 'i').exec(lineText.slice(col));
      if (fm) out.push({ title: `Replace \`${fm[0]}\` with \`${closer}\``, edits: [{ range: rng(ln, col, col + fm[0].length), newText: closer }], isPreferred: native });
      const opener = /\bon line (\d+)/.exec(first);
      if (!native && opener) {
        const indent = /^[ \t]*/.exec(a.src[+opener[1] - 1] || '')[0];
        out.push({ title: `Insert \`${closer}\` before this line`, edits: [{ range: rng(ln, 0, 0), newText: `${indent}${closer}\n` }], isPreferred: false });
      }
    } else if ((m = /^write `Clock = ([0-9.]+)` for /.exec(h))) {
      const t = toks.find((x) => x.s === col && x.t === 'number');
      if (t) out.push({ title: `Change to \`Clock = ${m[1]}\` (MHz)`, edits: [{ range: rng(ln, t.s, t.e), newText: m[1] }], isPreferred: true });
    } else if ((m = /register itself: write `([A-Za-z_][A-Za-z0-9_]*)[.`]/.exec(h)) || (m = /^the register is `([A-Za-z_][A-Za-z0-9_]*)`/.exec(h))) {
      const t = toks.find((x) => x.s === col && x.t === 'word');
      if (t && t.text !== m[1]) out.push({ title: `Change \`${t.text}\` to \`${m[1]}\``, edits: [{ range: rng(ln, t.s, t.e), newText: m[1] }], isPreferred: true });
    } else if ((m = /^compare the (number|bit)\b/.exec(h))) {
      const c = conditionAround(toks, col);
      if (c) {
        const expr = lineText.slice(c.s, c.e);
        const newText = `${isAtom(c.toks) ? expr : `(${expr})`} ${m[1] === 'bit' ? '= 1' : '<> 0'}`;
        out.push({ title: `Compare: \`${newText}\``, edits: [{ range: rng(ln, c.s, c.e), newText }], isPreferred: true });
      }
    }
  }

  // A routine of a library module the program does not include (help line), or of a module another file includes (message).
  const inc = helps.map((h) => /add `Include "([^"]+)"`/.exec(h)).find(Boolean) || /add `Include "([^"]+)"`/.exec(first);
  if (inc && !a.includes.some((i) => i.name.toLowerCase() === inc[1].toLowerCase())) {
    out.push({ title: `Add \`Include "${inc[1]}"\``, edits: [includeEdit(a, inc[1])], isPreferred: true });
  }

  // W-NARROW in an assignment: convert the value explicitly to the target's type, as --explain W-NARROW shows.
  const nm = /^assignment: (\w+) may not fit in (\w+)/.exec(first);
  if (nm && diag.code === 'W-NARROW') {
    const v = assignedValue(toks, col);
    if (v) {
      const expr = lineText.slice(v.s, v.e);
      out.push({ title: `Convert explicitly: \`${nm[2]}(${expr})\``, edits: [{ range: rng(ln, v.s, v.e), newText: `${nm[2]}(${expr})` }], isPreferred: false });
    }
  }
  return out;
}

module.exports = { quickFixes, includeAnchor, includeEdit, wrongName, helpLines, conditionAround, assignedValue, isAtom };
