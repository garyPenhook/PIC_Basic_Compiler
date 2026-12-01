'use strict';
// Semantic tokens: what each name is, which a grammar cannot tell from the text alone. A register or bit of the device,
// a constant, a parameter, a routine, a structure, a module, a label each get their own token type, so a theme can
// colour `PORTB` apart from a variable `portState`. Keywords, numbers, strings and comments are left to the grammar.

const path = require('path');
const ws = require('./workspace');
const { code, lower } = require('./scanner');
const { KEYWORDS, CONTEXTUAL } = require('./keywords');
const { isLabelToken } = require('./features');

const TOKEN_TYPES = ['namespace', 'type', 'struct', 'parameter', 'variable', 'property', 'function', 'label'];
const TOKEN_MODIFIERS = ['declaration', 'readonly', 'defaultLibrary', 'static'];

const KIND_TOKEN = {
  sub: ['function'], function: ['function'], proc: ['function'], interrupt: ['function'], event: ['function'],
  structure: ['struct'], type: ['type'], const: ['variable', 'readonly'], symbol: ['variable', 'readonly'], dim: ['variable'],
  module: ['namespace'], program: ['namespace'],
};

/**
 * Tokens of the document: [{ line, character, length, type, modifiers: [] }], in document order, at most one per name.
 * `type` is one of TOKEN_TYPES and each modifier one of TOKEN_MODIFIERS.
 */
function semanticTokens(ctx) {
  const a = ws.analyze(ctx.text);
  const ext = ws.externalSymbols(ctx, a);
  const info = ws.deviceInfo(ctx, a);
  const out = [];

  const globals = new Map();
  for (const s of a.syms) if (!s.local && !globals.has(s.name.toLowerCase())) globals.set(s.name.toLowerCase(), s);
  const external = new Map();
  for (const s of ext) if (!external.has(s.name.toLowerCase()) || (s.included && !external.get(s.name.toLowerCase()).included)) external.set(s.name.toLowerCase(), s);
  const decls = new Set(a.syms.map((s) => `${s.line}:${s.col}`));
  const fieldDecls = new Set();
  for (const s of a.syms) for (const f of s.fields || []) fieldDecls.add(`${f.line}:${f.col}`);

  // Scopes of the routines: line -> { names: lower name -> 'param' | 'local' | 'static' }, and parameter places.
  const scopeOf = new Array(a.lines.length).fill(null);
  for (const r of a.syms) {
    if (!ws.ROUTINES.has(r.kind)) continue;
    const names = new Map();
    for (const p of ws.paramDecls(a, r)) {
      names.set(p.name.toLowerCase(), 'param');
      decls.add(`${p.line}:${p.col}`);
    }
    for (const s of a.syms) if (s.local && s.line > r.line && s.line <= r.endLine) names.set(s.name.toLowerCase(), s.static ? 'static' : 'local');
    for (let ln = r.line; ln <= Math.min(r.endLine, a.lines.length - 1); ln += 1) scopeOf[ln] = names;
  }
  const modules = new Map(); // lower name -> analysis of the module, or null when not found
  const moduleOf = (name) => {
    const low = name.toLowerCase();
    if (!modules.has(low)) {
      const m = ws.moduleNamed(ctx, name, a);
      modules.set(low, m);
    }
    return modules.get(low);
  };
  const ownModule = (a.syms.find((s) => s.kind === 'module' || s.kind === 'program') || {}).name;
  // Only declarations from a library folder (or basil's built-in library) are marked defaultLibrary; the program's own
  // modules beside it are not.
  const libs = ws.libDirs(ctx).map((d) => path.resolve(d) + path.sep);
  const fromLibrary = (file) => !!file && (ws.isEmbedded(file) || libs.some((d) => path.resolve(file).startsWith(d)));

  const push = (line, t, type, modifiers) => out.push({ line, character: t.s, length: t.e - t.s, type, modifiers: modifiers || [] });
  const classify = (s, external_) => {
    const k = KIND_TOKEN[s.kind];
    if (!k) return null;
    const mods = k.slice(1);
    if (external_) mods.push('defaultLibrary');
    return [k[0], mods];
  };

  a.lines.forEach((line, ln) => {
    if (line.raw) return;
    const toks = code(line);
    let inConfig = false; // Config names and values are settings, not program names
    toks.forEach((t, i) => {
      if (t.t === 'punct' && t.text === ':') inConfig = false;
      if (t.t !== 'word' || inConfig) return;
      const low = t.text.toLowerCase();
      if (lower(t) === 'config' && t.stmtStart) {
        inConfig = true;
        return;
      }
      const at = `${ln}:${t.s}`;
      if (t.member) {
        const owner = toks[i - 2];
        if (!owner || owner.t !== 'word') return;
        const ol = owner.text.toLowerCase();
        const scope = scopeOf[ln];
        const ownerSym = (scope && scope.has(ol)) || globals.get(ol);
        if (!ownerSym || (typeof ownerSym === 'object' && ownerSym.kind === 'module')) {
          if (ownModule && ol === ownModule.toLowerCase() && globals.has(low)) {
            const c = classify(globals.get(low), false);
            if (c) push(ln, t, c[0], c[1]);
            return;
          }
          const m = moduleOf(owner.text);
          const s = m && m.a.syms.find((x) => x.vis === 'public' && !x.local && x.name.toLowerCase() === low);
          if (s) {
            const c = classify(s, fromLibrary(m.file));
            if (c) push(ln, t, c[0], c[1]);
            return;
          }
        }
        if (info && info.regs.has(ol) && !globals.has(ol)) {
          push(ln, t, 'property', ['defaultLibrary']);
          return;
        }
        if (ownerSym) {
          const sym = typeof ownerSym === 'object' ? ownerSym : ws.lookup(ctx, a, owner.text, ln, ext);
          if (sym && sym.type && ws.structureNamed(ctx, a, sym.type, ext)) push(ln, t, 'property');
        }
        return;
      }
      if (isLabelToken(toks, i)) {
        push(ln, t, 'label', i === 0 && toks.length === 2 ? ['declaration'] : []);
        return;
      }
      if (KEYWORDS.has(low) && !CONTEXTUAL.includes(KEYWORDS.get(low))) return;
      if (fieldDecls.has(at)) {
        push(ln, t, 'property', ['declaration']);
        return;
      }
      const scope = scopeOf[ln];
      const local = scope && scope.get(low);
      if (local) {
        push(ln, t, local === 'param' ? 'parameter' : 'variable', [...(decls.has(at) ? ['declaration'] : []), ...(local === 'static' ? ['static'] : [])]);
        return;
      }
      const g = globals.get(low);
      if (g) {
        const c = classify(g, false);
        if (c) push(ln, t, c[0], decls.has(at) ? ['declaration', ...c[1]] : c[1]);
        return;
      }
      const e = external.get(low);
      if (e) {
        const c = classify(e, fromLibrary(e.file));
        if (c) push(ln, t, c[0], c[1]);
        return;
      }
      if (toks[i + 1] && toks[i + 1].t === 'punct' && toks[i + 1].text === '.' && moduleOf(t.text)) {
        push(ln, t, 'namespace');
        return;
      }
      if (info && (info.regs.has(low) || info.bits.has(low))) push(ln, t, 'variable', ['defaultLibrary']);
    });
  });
  return out;
}

/** The LSP encoding of `tokens`: five numbers per token, each place relative to the previous token. */
function encode(tokens) {
  const data = [];
  let line = 0;
  let ch = 0;
  for (const t of tokens) {
    const dl = t.line - line;
    data.push(dl, dl === 0 ? t.character - ch : t.character, t.length, TOKEN_TYPES.indexOf(t.type), t.modifiers.reduce((m, x) => m | (1 << TOKEN_MODIFIERS.indexOf(x)), 0));
    line = t.line;
    ch = t.character;
  }
  return data;
}

module.exports = { TOKEN_TYPES, TOKEN_MODIFIERS, semanticTokens, encode };
