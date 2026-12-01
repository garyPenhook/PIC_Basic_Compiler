'use strict';
// Declaration index for outline, go-to-definition, hover, completion and signature help.

const { scan, code, lower } = require('./scanner');

const MODS = new Set(['public', 'private', 'inline', 'noinline', 'reentrant', 'export', 'extern', 'static', 'volatile']);

/** The type named after `As` in `toks` from index `i` on, up to `=` or the end: `Byte`, `String(20)`, `PORTB.0`. */
function typeAfterAs(lineText, toks, i) {
  let depth = 0;
  for (; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t === 'punct' && t.text === '(') depth += 1;
    else if (t.t === 'punct' && t.text === ')') depth -= 1;
    else if (depth === 0 && t.t === 'word' && lower(t) === 'as') {
      const first = toks[i + 1];
      if (!first) return '';
      let last = i + 1;
      while (last + 1 < toks.length && !(toks[last + 1].t === 'punct' && toks[last + 1].text === '=')) last += 1;
      return lineText.slice(first.s, toks[last].e).trim();
    }
  }
  return '';
}

/**
 * Extracts declarations from source text (`lines`, when given, is `scan(text)`).
 * Symbol: { name, kind, line, col, vis, signature, params, paramsAt, returns, type, fields, doc, endLine, local, static }
 * kind: module | program | sub | function | proc | interrupt | event | structure | type | const | dim | symbol
 * paramsAt is the column where the parameter list starts; a structure has fields [{ name, type, line, col }].
 */
function parseSymbols(text, lines) {
  lines = lines || scan(text);
  const syms = [];
  const open = []; // routine/structure symbols still waiting for their End
  let comment = [];

  lines.forEach((line, ln) => {
    if (line.raw || line.inComment) {
      comment = [];
      return;
    }
    const toks = code(line);
    if (toks.length === 0) {
      const c = line.tokens.find((t) => t.t === 'comment');
      if (c) comment.push(c.text.replace(/^('+|\/\/)\s?/, ''));
      else comment = [];
      return;
    }
    const doc = comment.join('\n');
    comment = [];

    let k = 0;
    let vis = 'private';
    let isExtern = false; // `Extern Sub/Function` has no body, so no End to wait for
    let isStatic = false;
    while (k < toks.length - 1 && toks[k].t === 'word' && MODS.has(lower(toks[k]))) {
      if (lower(toks[k]) === 'public') vis = 'public';
      if (lower(toks[k]) === 'extern') isExtern = true;
      if (lower(toks[k]) === 'static') isStatic = true;
      k += 1;
    }
    const w = lower(toks[k]);
    const nameTok = toks[k + 1];
    const add = (kind, tok, extra) => {
      const s = Object.assign({ name: tok.text, kind, line: ln, col: tok.s, vis, doc, endLine: ln }, extra);
      syms.push(s);
      return s;
    };

    if ((w === 'module' || w === 'program') && nameTok && nameTok.t === 'word') {
      add(w, nameTok);
    } else if (['sub', 'function', 'proc', 'interrupt', 'event'].includes(w) && nameTok && nameTok.t === 'word') {
      // Signature: from the name to the end of the code on this line.
      const sig = line.text.slice(nameTok.s, toks[toks.length - 1].e);
      const open_ = line.text.indexOf('(', nameTok.e);
      let params = '';
      let close = -1;
      if (open_ >= 0) {
        let depth = 0;
        for (let i = open_; i < line.text.length; i += 1) {
          if (line.text[i] === '(') depth += 1;
          else if (line.text[i] === ')' && --depth === 0) {
            close = i;
            break;
          }
        }
        params = line.text.slice(open_ + 1, close < 0 ? undefined : close);
      }
      let returns = '';
      if (close >= 0) {
        const m = /^\s*(?:As\s+|,\s*)([A-Za-z_][A-Za-z0-9_]*(?:\s*\(\s*\d+\s*\))?)/i.exec(line.text.slice(close + 1));
        if (m) returns = m[1];
      }
      const s = add(w, nameTok, { signature: sig, params, paramsAt: open_ >= 0 ? open_ + 1 : -1, returns });
      if (!isExtern) open.push(s);
    } else if (w === 'structure' && nameTok && nameTok.t === 'word') {
      open.push(add('structure', nameTok, { fields: [] }));
    } else if (open.length && open[open.length - 1].kind === 'structure' && w !== 'end' && toks[k].t === 'word') {
      // A field: `Name [(n)] As Type` (or an alias such as `Enabled As Val.0`).
      const type = typeAfterAs(line.text, toks, k + 1);
      if (type) open[open.length - 1].fields.push({ name: toks[k].text, type, line: ln, col: toks[k].s, doc });
    } else if (w === 'type' && nameTok && nameTok.t === 'word') {
      add('type', nameTok);
    } else if (w === 'symbol' && nameTok && nameTok.t === 'word') {
      add('symbol', nameTok, { signature: line.text.slice(nameTok.s).trim() });
    } else if (w === 'const' || w === 'dim') {
      // `Dim a, b(4) As Byte`: every name before `As` or `=`.
      const inRoutine = open.length > 0;
      const type = typeAfterAs(line.text, toks, k + 1);
      let depth = 0;
      let expectName = true;
      for (let i = k + 1; i < toks.length; i += 1) {
        const t = toks[i];
        if (t.t === 'punct' && t.text === '(') depth += 1;
        else if (t.t === 'punct' && t.text === ')') depth -= 1;
        else if (depth === 0 && t.t === 'word' && lower(t) === 'as') break;
        else if (depth === 0 && t.t === 'punct' && t.text === '=') break;
        else if (depth === 0 && t.t === 'punct' && t.text === ',') expectName = true;
        else if (depth === 0 && t.t === 'word' && expectName) {
          add(w, t, { signature: line.text.slice(toks[k].s, toks[toks.length - 1].e).trim(), local: inRoutine, type, static: isStatic });
          expectName = false;
        }
      }
    } else if (w === 'end' || w === 'endproc') {
      const target = lower(toks[k + 1]);
      if (w === 'endproc' || ['sub', 'function', 'interrupt', 'event', 'structure'].includes(target)) {
        const s = open.pop();
        if (s) s.endLine = ln;
      }
    }
  });
  return syms;
}

/** `Include "Name"` targets in a file: { name, line, col } with col the column of the name inside the quotes. */
function parseIncludes(text, lines) {
  const out = [];
  (lines || scan(text)).forEach((line, ln) => {
    if (line.raw || line.inComment) return;
    const toks = code(line);
    if (toks.length >= 2 && lower(toks[0]) === 'include' && toks[1].t === 'string') {
      out.push({ name: toks[1].text.replace(/^"|"$/g, ''), line: ln, col: toks[1].s + 1 });
    }
  });
  return out;
}

module.exports = { parseSymbols, parseIncludes, typeAfterAs };
