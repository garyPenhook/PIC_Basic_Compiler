'use strict';
// Editor features on the shared analysis: hover, completion, go to definition, references, rename, highlights,
// signature help, document links, document and workspace symbols. No editor API: both the VS Code extension and the
// language server (basil-lsp) call these and convert the plain results. Positions are { line, character }, 0-based,
// counted in UTF-16 code units (JavaScript string indexes), as VS Code and LSP both count them. Kinds are strings
// (function, variable, ...) that each editor maps to its own numbers.

const path = require('path');
const ws = require('./workspace');
const docs = require('./hoverdocs');
const { CANONICAL, ALIASES, CONTEXTUAL, KEYWORDS, TYPES, DOCS } = require('./keywords');
const { code, lower } = require('./scanner');
const { listDevices } = require('./project');

// The modifiers a number takes after a dot (LANGUAGE.md 3.4); test.js checks them against MODIFIER_NAMES in src/sema.rs.
const MODIFIERS = ['Byte0', 'Byte1', 'Byte2', 'Byte3', 'Word0', 'Word1', 'Bytes', 'Words', 'Bits', 'Booleans', 'AsByte', 'AsShortInt', 'AsWord', 'AsInteger', 'AsLongWord', 'AsLongInt'];
const TYPE_BYTES = { bit: 1, boolean: 1, byte: 1, char: 1, shortint: 1, sbyte: 1, word: 2, integer: 2, sword: 2, longword: 4, longint: 4, long: 4, dword: 4, float: 4 };

const fence = (ctx) => ctx.fence || 'picbasic';
const block = (ctx, text) => '```' + fence(ctx) + '\n' + text + '\n```';
const rng = (line, s, e) => ({ start: { line, character: s }, end: { line, character: e } });
const tokRange = (line, t) => rng(line, t.s, t.e);
const isPunct = (t, ch) => !!t && t.t === 'punct' && t.text === ch;
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const KIND_OF = { module: 'module', program: 'module', sub: 'method', proc: 'method', function: 'function', interrupt: 'event', event: 'event', structure: 'struct', type: 'class', const: 'constant', dim: 'variable', symbol: 'constant', param: 'variable', field: 'field' };

// --- what a name refers to -----------------------------------------------------------------------

/** Labels of the routine (or the program body) around `line`: [{ name, line, col }]. */
function labelsAround(a, line) {
  const r = ws.routineAt(a, line);
  const from = r ? r.line : 0;
  const to = r ? r.endLine : a.lines.length - 1;
  const out = [];
  for (let ln = from; ln <= to; ln += 1) {
    const l = a.lines[ln];
    if (!l || l.raw || (!r && ws.routineAt(a, ln))) continue;
    const toks = code(l);
    if (toks.length === 2 && toks[0].t === 'word' && isPunct(toks[1], ':')) out.push({ name: toks[0].text, line: ln, col: toks[0].s });
  }
  return out;
}

/** True when token `i` of a statement is a label: a definition (`name:` alone on the line) or after GoTo / GoSub. */
function isLabelToken(toks, i) {
  const t = toks[i];
  if (t.t !== 'word' || t.member) return false;
  if (i === 0 && toks.length === 2 && isPunct(toks[1], ':')) return true;
  // GoTo a / GoSub a / On n GoTo a, b, c: every name after the jump word up to the end of the statement.
  for (let j = i - 1; j >= 0; j -= 1) {
    const p = toks[j];
    if (isPunct(p, ':')) return false;
    const w = lower(p);
    if (w === 'goto' || w === 'gosub') return true;
    if (!(isPunct(p, ',') || (p.t === 'word' && j < i))) return false;
  }
  return false;
}

/**
 * What the identifier at `pos` names, or null:
 *   { kind: 'symbol', sym }                    a declaration (sym.scope: param | local | global | external)
 *   { kind: 'field', field, struct, file }     a structure field after `variable.`
 *   { kind: 'module', mod, file, a }           a module name
 *   { kind: 'register', reg } / { kind: 'bit', bits }   a name of the device
 *   { kind: 'label', name, def }               a GoTo label
 *   { kind: 'keyword', canon }
 * Every result also has `tok` (the token) and `line`.
 */
function targetAt(ctx, a, pos, ext) {
  const w = ws.wordAt(a, pos);
  if (!w) return null;
  const { tok, owner, toks, i } = w;
  const line = pos.line;
  const low = tok.text.toLowerCase();
  ext = ext || ws.externalSymbols(ctx, a);
  const base = { tok, line };
  if (tok.member) {
    if (!owner) return null;
    const ownSym = ws.lookup(ctx, a, owner.text, line, ext);
    if (!ownSym || ownSym.kind === 'module') {
      const m = ws.moduleNamed(ctx, owner.text, a);
      const s = m && m.a.syms.find((x) => x.vis === 'public' && !x.local && sameName(x.name, low));
      if (s) return { ...base, kind: 'symbol', sym: { ...s, file: m.file, module: m.mod.name, scope: 'external', qualified: true } };
      const self = ownSym && ownSym.kind === 'module' && a.syms.find((x) => !x.local && x.kind !== 'module' && sameName(x.name, low));
      if (self) return { ...base, kind: 'symbol', sym: { ...self, scope: 'global', file: ctx.file, own: true } };
    }
    if (ownSym && ownSym.type) {
      const st = ws.structureNamed(ctx, a, ownSym.type, ext);
      const f = st && st.struct.fields && st.struct.fields.find((x) => sameName(x.name, low));
      if (f) return { ...base, kind: 'field', field: f, struct: st.struct, file: st.file };
    }
    const info = ws.deviceInfo(ctx, a);
    const reg = info && info.regs.get(owner.text.toLowerCase());
    const bits = reg && (info.bits.get(low) || []).filter((b) => info.regs.get(b.reg.toLowerCase()) === reg);
    if (bits && bits.length) return { ...base, kind: 'bit', bits, info };
    return null;
  }
  if (isLabelToken(toks, i)) {
    const def = labelsAround(a, line).find((l) => sameName(l.name, low));
    return { ...base, kind: 'label', name: tok.text, def };
  }
  const canon = KEYWORDS.get(low);
  if (canon && !CONTEXTUAL.includes(canon)) return { ...base, kind: 'keyword', canon };
  const sym = ws.lookup(ctx, a, tok.text, line, ext);
  if (sym && sym.kind !== 'module' && sym.kind !== 'program') return { ...base, kind: 'symbol', sym };
  const m = ws.moduleNamed(ctx, tok.text, a);
  if (m) return { ...base, kind: 'module', mod: m.mod, file: m.file, a: m.a };
  if (sym) return { ...base, kind: 'symbol', sym };
  if (canon) return { ...base, kind: 'keyword', canon };
  const info = ws.deviceInfo(ctx, a);
  if (info) {
    const reg = info.regs.get(low);
    if (reg) return { ...base, kind: 'register', reg, info };
    const bits = info.bits.get(low);
    if (bits) return { ...base, kind: 'bit', bits, info };
  }
  return null;
}

// --- hover --------------------------------------------------------------------------------------

const ROUTINE_KINDS = ws.ROUTINES;

/** Markdown for a declaration: its signature, parameters, return type, doc comment and where it is. */
function symbolDoc(ctx, s) {
  const parts = [block(ctx, s.signature || `${s.kind} ${s.name}`)];
  if (ROUTINE_KINDS.has(s.kind)) {
    const ps = docs.parseParams(s.params);
    if (ps.length) parts.push('**Parameters**\n' + ps.map((p) => '- `' + p.name + (p.array ? '()' : '') + (p.type ? ' As ' + p.type : '') + (p.def ? ' = ' + p.def : '') + '` — ' + docs.paramMode(p)).join('\n'));
    if (s.returns) parts.push(`**Returns** \`${s.returns}\``);
  }
  if (s.kind === 'structure' && s.fields && s.fields.length) parts.push('**Fields**\n' + s.fields.map((f) => '- `' + f.name + ' As ' + f.type + '`').join('\n'));
  if (s.doc) parts.push(s.doc.replace(/\n/g, '  \n'));
  const where = s.own || (ctx.file && s.file === ctx.file) ? `line ${s.line + 1}` : `${s.module || path.basename(s.file || '')}, ${path.basename(s.file || '')}:${s.line + 1}`;
  const scope = s.scope === 'local' ? 'local ' : s.vis === 'public' ? 'public ' : '';
  parts.push(`*${scope}${s.kind}, ${where}*`);
  return parts.join('\n\n');
}

/** Markdown for a module: what it does (the comment under `Module`) and its public declarations. */
function moduleDoc(file, a, mod) {
  const lines = [`**Module ${mod.name}**`, docs.moduleDoc(a.text)];
  const pub = a.syms.filter((x) => x.vis === 'public' && !x.local);
  if (pub.length) lines.push(pub.map((x) => '- `' + (x.signature || x.name) + '`').join('\n'));
  lines.push(`*${path.basename(file)}*`);
  return lines.filter(Boolean).join('\n\n');
}

/** The token of the line that holds `character`, of any type, or null. */
function tokenAt(a, pos) {
  const line = a.lines[pos.line];
  if (!line) return null;
  return line.tokens.find((t) => t.s <= pos.character && pos.character < t.e) || line.tokens.find((t) => t.t !== 'comment' && t.s <= pos.character && pos.character <= t.e) || null;
}

/** Hover for `pos`: { contents (Markdown), range } or null. */
function hover(ctx, pos) {
  const a = ws.analyze(ctx.text);
  const line = a.lines[pos.line];
  if (!line || line.raw) return null;
  const lineText = a.src[pos.line] || '';

  // Include "name": what the module does.
  const inc = a.includes.find((x) => x.line === pos.line);
  if (inc && pos.character >= inc.col - 1 && pos.character <= inc.col + inc.name.length) {
    const range = rng(pos.line, inc.col, inc.col + inc.name.length);
    const file = ws.resolveInclude(ctx, ctx.file, inc.name);
    const fa = file && ws.fileAnalysis(file, ctx.openText);
    const mod = fa && fa.syms.find((s) => s.kind === 'module');
    if (mod) return { contents: moduleDoc(file, fa, mod), range };
    return { contents: `No library module \`${inc.name}\` found in a \`lib\` folder or next to this file.`, range };
  }

  const t = tokenAt(a, pos);
  if (!t || t.t === 'comment' || t.t === 'string' || t.t === 'pp') return null;
  if (t.t === 'number') {
    const nd = docs.numberDoc(t.text);
    return nd ? { contents: nd, range: tokRange(pos.line, t) } : null;
  }
  const w = ws.wordAt(a, pos);
  if (!w) return null;
  const range = tokRange(pos.line, w.tok);
  const low = w.tok.text.toLowerCase();
  const info = ws.deviceInfo(ctx, a);

  // Config FIELD = SETTING
  if (/^\s*Config\b/i.test(lineText) && info) {
    const before = lineText.slice(0, w.tok.s);
    if (before.lastIndexOf('=') > before.lastIndexOf(',')) {
      const fm = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/.exec(before);
      const f = fm && info.config.get(fm[1].toLowerCase());
      const st = f && f.settings.find((x) => x.name.toLowerCase() === low);
      if (st) return { contents: docs.settingDoc(info, f, st), range };
    } else if (info.config.has(low)) return { contents: docs.configDoc(info, info.config.get(low)), range };
  }

  const tg = targetAt(ctx, a, pos);
  if (!tg) return null;
  switch (tg.kind) {
    case 'keyword':
      return { contents: block(ctx, tg.canon) + (DOCS[tg.canon] ? '\n\n' + DOCS[tg.canon] : ''), range };
    case 'module':
      return { contents: moduleDoc(tg.file, tg.a, tg.mod), range };
    case 'label':
      return { contents: block(ctx, tg.name + ':') + `\n\n*label${tg.def ? `, line ${tg.def.line + 1}` : ', not found in this routine'}*`, range };
    case 'field':
      return { contents: block(ctx, `${tg.field.name} As ${tg.field.type}`) + `\n\n*field of structure \`${tg.struct.name}\`${tg.field.doc ? '*\n\n' + tg.field.doc : '*'}`, range };
    case 'register':
      return { contents: docs.regDoc(tg.info, tg.reg), range };
    case 'bit':
      return { contents: docs.bitDoc(tg.info, tg.bits), range };
    case 'symbol': {
      const s = tg.sym;
      if (s.scope === 'param') return { contents: docs.paramDoc(s.routine, s).replace(/^`([^`]*)`/, (m0, sig) => block(ctx, sig)), range };
      let md = symbolDoc(ctx, s);
      // `Dim led As PORTB.0`: also describe the register behind the alias.
      const am = info && s.signature && /\bAs\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.(\d+))?\s*$/i.exec(s.signature);
      const ar = am && info.regs.get(am[1].toLowerCase());
      if (ar) md += `\n\n---\n\n${am[2] !== undefined ? `Alias for bit ${am[2]} of ` : 'Alias for '}**${ar.name}** at \`${docs.hex(ar.addr, 3)}\`.`;
      return { contents: md, range };
    }
    default:
      return null;
  }
}

// --- completion ---------------------------------------------------------------------------------

/** A completion item for a declaration. */
function symbolItem(ctx, s, sortPrefix, extra) {
  return Object.assign({ label: s.name, kind: KIND_OF[s.kind] || 'text', detail: s.signature || s.kind, documentation: symbolDoc(ctx, s), sortText: sortPrefix + s.name }, extra);
}

/** Snippet text for a call: `Name(${1:a}, ${2:b})`. */
function callSnippet(ctx, s) {
  const ps = docs.parseParams(s.params).filter((p) => p.name);
  const esc = (x) => x.replace(/[$}\\]/g, '\\$&');
  return `${esc(s.name)}(${ps.map((p, i) => '${' + (i + 1) + ':' + esc(p.name) + '}').join(', ')})$0`;
}

/** The modules an `Include "` may name: the library and the modules beside the document. */
function moduleItems(ctx) {
  const out = new Map();
  const add = (name, file) => {
    if (out.has(name.toLowerCase())) return;
    const fa = ws.fileAnalysis(file, ctx.openText);
    const mod = fa && fa.syms.find((s) => s.kind === 'module');
    if (!mod) return;
    out.set(name.toLowerCase(), { label: name, kind: 'module', detail: `Module ${mod.name}`, documentation: moduleDoc(file, fa, mod), sortText: name });
  };
  if (ctx.file) {
    for (const f of ws.dirNames(path.dirname(ctx.file))) {
      if (/\.bas$/i.test(f) && !f.startsWith('.') && path.join(path.dirname(ctx.file), f) !== ctx.file) add(f.slice(0, -4), path.join(path.dirname(ctx.file), f));
    }
  }
  for (const m of ws.libModules(ctx)) add(m.name, m.file);
  return [...out.values()];
}

/** Completion items at `pos`: [{ label, kind, detail, documentation, sortText, insertText, insertTextFormat }]. */
function completion(ctx, pos) {
  const a = ws.analyze(ctx.text);
  const line = a.lines[pos.line];
  if (!line || line.raw) return [];
  const lineText = a.src[pos.line] || '';
  const prefix = lineText.slice(0, pos.character);
  const after = lineText.slice(pos.character);

  if (/^\s*Include\s+"[^"]*$/i.test(prefix)) return moduleItems(ctx);
  const t = line.tokens.find((x) => x.s < pos.character && pos.character <= x.e && (x.t === 'comment' || x.t === 'pp' || (x.t === 'string' && (pos.character < x.e || !/"$/.test(x.text) || x.text.length === 1))));
  if (t || (line.inComment && !line.tokens.some((x) => x.s < pos.character))) return [];
  if (/^\s*Device\s*=?\s*[A-Za-z0-9]*$/i.test(prefix)) {
    return listDevices(ws.deviceDirs(ctx)).map((d) => ({ label: d.name, kind: 'value', detail: d.family, documentation: d.pack ? `${d.pack} ${d.packVersion}` : undefined, sortText: d.name }));
  }
  const info = ws.deviceInfo(ctx, a);
  const ext = ws.externalSymbols(ctx, a);

  // After `name.`: a module's public members, a structure's fields, a register's bits, a number's modifiers.
  const qm = /([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z0-9_]*$/.exec(prefix);
  if (qm && !/[A-Za-z0-9_$%#]$/.test(prefix.slice(0, qm.index))) {
    const owner = ws.lookup(ctx, a, qm[1], pos.line, ext);
    if (!owner || owner.kind === 'module') {
      const m = ws.moduleNamed(ctx, qm[1], a);
      if (m) return m.a.syms.filter((x) => x.vis === 'public' && !x.local).map((x) => symbolItem(ctx, { ...x, file: m.file, module: m.mod.name }, '0'));
    }
    if (owner && owner.type) {
      const st = ws.structureNamed(ctx, a, owner.type, ext);
      if (st) return (st.struct.fields || []).map((f) => ({ label: f.name, kind: 'field', detail: `${f.name} As ${f.type}`, documentation: f.doc || undefined, sortText: '0' + f.name }));
      const bytes = TYPE_BYTES[owner.type.toLowerCase()];
      if (bytes) {
        return MODIFIERS.filter((m) => {
          const n = /^(Byte|Word)(\d)$/.exec(m);
          return !n || (n[1] === 'Byte' ? +n[2] < bytes : bytes === 4);
        }).map((m) => ({ label: m, kind: 'property', detail: 'modifier', sortText: '0' + m }));
      }
    }
    const reg = info && info.regs.get(qm[1].toLowerCase());
    if (reg) {
      return reg.fields.filter((f) => !f.legacy).map((f) => ({ label: f.name, kind: 'enumMember', detail: `${reg.name} ${f.width === 1 ? 'bit ' + f.pos : 'bits ' + (f.pos + f.width - 1) + ':' + f.pos}`, sortText: '0' + f.name }));
    }
    return [];
  }

  // Config FIELD = SETTING: the fields, or the values of the field just before `=`.
  if (/^\s*Config\b/i.test(prefix) && info) {
    const fm = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[A-Za-z0-9_]*$/.exec(prefix);
    const f = fm && info.config.get(fm[1].toLowerCase());
    if (f) return f.settings.map((x) => ({ label: x.name, kind: 'enumMember', detail: `${f.name} = ${x.value}`, documentation: docs.settingDoc(info, f, x), sortText: x.name }));
    return [...info.config.values()].map((f) => ({ label: f.name, kind: 'property', detail: `${f.reg}, ${f.settings.length} values`, documentation: docs.configDoc(info, f), sortText: f.name }));
  }

  // After `As`, types come first.
  const afterAs = /\bAs\s+[A-Za-z0-9_]*$/i.test(prefix);
  const callable = !/^\s*\(/.test(after) && !/(AddressOf\s*\(|@)\s*[A-Za-z0-9_]*$/i.test(prefix);
  const items = [];
  const seen = new Set();
  const push = (it) => {
    const key = it.label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push(it);
  };
  const r = ws.routineAt(a, pos.line);
  if (r && !afterAs) {
    for (const p of ws.paramDecls(a, r)) push({ label: p.name, kind: 'variable', detail: docs.paramText(p), documentation: docs.paramDoc(r, p), sortText: '0' + p.name });
    for (const s of a.syms) if (s.local && s.line > r.line && s.line <= r.endLine) push(symbolItem(ctx, { ...s, scope: 'local', own: true }, '0'));
  }
  for (const s of a.syms) {
    if (s.local || s.kind === 'program') continue;
    const isType = s.kind === 'structure' || s.kind === 'type';
    if (afterAs && !isType) continue;
    const extra = ROUTINE_KINDS.has(s.kind) && s.kind !== 'interrupt' && s.kind !== 'event' && callable && !afterAs ? { insertText: callSnippet(ctx, s), insertTextFormat: 'snippet' } : undefined;
    push(symbolItem(ctx, { ...s, own: true, file: ctx.file }, isType && afterAs ? '0' : '1', extra));
  }
  for (const k of CANONICAL.concat(ALIASES, CONTEXTUAL)) {
    const type = TYPES.has(k);
    if (afterAs && !type) continue;
    push({ label: k, kind: type ? 'type' : 'keyword', documentation: DOCS[k], sortText: (type && afterAs ? '0' : '2') + k });
  }
  for (const s of ext) {
    const isType = s.kind === 'structure' || s.kind === 'type';
    if (afterAs && !isType) continue;
    const it = symbolItem(ctx, s, isType && afterAs ? '0' : s.included ? '1' : '5');
    if (!s.included) it.detail += `  (Include "${s.module || path.basename(s.file, '.bas')}")`;
    if (ROUTINE_KINDS.has(s.kind) && s.kind !== 'interrupt' && s.kind !== 'event' && callable && !afterAs) Object.assign(it, { insertText: callSnippet(ctx, s), insertTextFormat: 'snippet' });
    push(it);
  }
  if (info) {
    for (const reg of new Set(info.regs.values())) push({ label: reg.name, kind: 'field', detail: `register ${docs.hex(reg.addr, 3)}, ${reg.width} bits`, documentation: docs.regDoc(info, reg), sortText: (afterAs ? '1' : '3') + reg.name });
    if (!afterAs) {
      for (const list of info.bits.values()) {
        const b = list[0];
        push({ label: b.name, kind: 'enumMember', detail: `${b.reg} ${b.width === 1 ? 'bit ' + b.pos : 'bits ' + (b.pos + b.width - 1) + ':' + b.pos}`, documentation: docs.bitDoc(info, list), sortText: '4' + b.name });
      }
    }
  }
  return items;
}

// --- signature help -----------------------------------------------------------------------------

/** `Name(a, b)` signatures of the built-in routines, read from their documentation. */
const INTRINSIC_SIGS = (() => {
  const out = new Map();
  for (const [k, d] of Object.entries(DOCS)) {
    const m = new RegExp('`(' + k + ')\\(([^)`]*)\\)`').exec(d);
    if (m) out.set(k.toLowerCase(), { name: k, params: m[2], doc: d });
  }
  return out;
})();

/** Signature help at `pos`: { label, documentation, parameters: [[start, end]], activeParameter } or null. */
function signatureHelp(ctx, pos) {
  const a = ws.analyze(ctx.text);
  const line = a.lines[pos.line];
  if (!line || line.raw) return null;
  // Tokens before the cursor; a string is one token, so its commas do not count.
  const toks = code(line).filter((t) => t.s < pos.character);
  let depth = 0;
  let commas = 0;
  let open = -1;
  for (let i = toks.length - 1; i >= 0; i -= 1) {
    const t = toks[i];
    if (isPunct(t, ')')) depth += 1;
    else if (isPunct(t, '(')) {
      if (depth === 0) {
        open = i;
        break;
      }
      depth -= 1;
    } else if (isPunct(t, ',') && depth === 0) commas += 1;
  }
  if (open < 1 || toks[open - 1].t !== 'word') return null;
  const nameTok = toks[open - 1];
  const before = toks[open - 2];
  if (before && before.t === 'word' && ['sub', 'function', 'proc', 'event', 'interrupt', 'dim'].includes(lower(before))) return null;
  let s = null;
  const tg = targetAt(ctx, a, { line: pos.line, character: nameTok.s });
  if (tg && tg.kind === 'symbol' && ['sub', 'function', 'proc'].includes(tg.sym.kind)) s = tg.sym;
  let params;
  let name;
  let doc;
  let returns = '';
  if (s) {
    params = docs.parseParams(s.params).filter((p) => p.name).map(docs.paramText);
    name = s.name;
    doc = s.doc;
    returns = s.returns;
  } else {
    const intr = INTRINSIC_SIGS.get(nameTok.text.toLowerCase());
    if (!intr) return null;
    params = intr.params.split(',').map((x) => x.trim()).filter(Boolean);
    name = intr.name;
    doc = intr.doc;
  }
  let label = name + '(';
  const offsets = [];
  params.forEach((p, i) => {
    if (i) label += ', ';
    offsets.push([label.length, label.length + p.length]);
    label += p;
  });
  label += ')' + (returns ? ' As ' + returns : '');
  return { label, documentation: doc || undefined, parameters: offsets, activeParameter: Math.min(commas, Math.max(0, offsets.length - 1)) };
}

// --- definition, references, rename, highlights ------------------------------------------------

const declRange = (s) => rng(s.line, s.col, s.col + s.name.length);

/** Where the name at `pos` is declared: [{ file, range }] (empty when unknown or built in). */
function definition(ctx, pos) {
  const a = ws.analyze(ctx.text);
  const inc = a.includes.find((x) => x.line === pos.line && pos.character >= x.col - 1 && pos.character <= x.col + x.name.length);
  if (inc) {
    const file = ws.resolveInclude(ctx, ctx.file, inc.name);
    if (!file) return [];
    const fa = ws.fileAnalysis(file, ctx.openText);
    const mod = fa && fa.syms.find((s) => s.kind === 'module');
    return [{ file, range: mod ? declRange(mod) : rng(0, 0, 0) }];
  }
  const tg = targetAt(ctx, a, pos);
  if (!tg) return [];
  if (tg.kind === 'symbol') return [{ file: tg.sym.file || ctx.file, range: declRange(tg.sym) }];
  if (tg.kind === 'field') return [{ file: tg.file || ctx.file, range: declRange(tg.field) }];
  if (tg.kind === 'label' && tg.def) return [{ file: ctx.file, range: declRange(tg.def) }];
  if (tg.kind === 'module') return [{ file: tg.file, range: declRange(tg.mod) }];
  return [];
}

/** Lines [from, to] of routines in `a` that declare their own `name` (a parameter or local), which hides a global. */
function shadowingRoutines(a, name) {
  return a.syms
    .filter((r) => ws.ROUTINES.has(r.kind) && (ws.paramDecls(a, r).some((p) => sameName(p.name, name)) || a.syms.some((s) => s.local && s.line > r.line && s.line <= r.endLine && sameName(s.name, name))))
    .map((r) => [r.line, r.endLine]);
}

/** Files of the project whose `Include` reads the module file `modFile` (an Include names the file, not the module). */
function includers(ctx, modFile) {
  const out = [];
  const target = path.resolve(modFile);
  const stem = path.basename(modFile).replace(/\.bas$/i, '');
  for (const f of ws.projectFiles(ctx)) {
    if (path.resolve(f) === target) continue;
    const fa = ws.fileAnalysis(f, ctx.openText);
    const hit = fa && fa.includes.find((i) => sameName(i.name.replace(/\.bas$/i, ''), stem));
    if (!hit) continue;
    const resolved = ws.resolveInclude({ ...ctx, file: f }, f, hit.name);
    if (resolved && path.resolve(resolved) === target) out.push(f);
  }
  return out;
}

/**
 * Every place the target is named, as [{ file, range, decl }]. Names are compared without case, as the compiler
 * compares them. A local or parameter is searched in its routine, a declaration of a file in that file (outside the
 * routines that hide it), and a public declaration of a module also in the files that include the module, unqualified
 * or as `Module.Name`.
 */
function occurrences(ctx, a, tg) {
  const out = [];
  const add = (file, line, t, decl) => out.push({ file, range: tokRange(line, t), decl: !!decl });
  if (tg.kind === 'label') {
    const r = ws.routineAt(a, tg.line);
    for (const { tok, toks, i, line } of ws.wordTokens(a, r ? r.line : 0, r ? r.endLine : undefined)) {
      if (!r && ws.routineAt(a, line)) continue;
      if (sameName(tok.text, tg.name) && isLabelToken(toks, i)) add(ctx.file, line, tok, i === 0 && toks.length === 2);
    }
    return out;
  }
  if (tg.kind === 'register' || tg.kind === 'bit') {
    const name = tg.tok.text;
    for (const { tok, line, toks, i } of ws.wordTokens(a)) {
      if (!sameName(tok.text, name)) continue;
      if (tg.kind === 'register' && tok.member) continue;
      if (tg.kind === 'bit' && tok.member) {
        const owner = toks[i - 2];
        if (!owner || !tg.bits.some((b) => sameName(b.reg, owner.text))) continue;
      }
      add(ctx.file, line, tok);
    }
    return out;
  }
  if (tg.kind === 'field') {
    // `variable.Field` where the variable has the structure's type, in the structure's file and the files that see it.
    const files = new Set([tg.file || ctx.file, ctx.file]);
    const st = tg.struct;
    if (st.vis === 'public' && tg.file) {
      const fa = ws.fileAnalysis(tg.file, ctx.openText);
      const mod = fa && ws.moduleName(fa);
      if (mod) includers(ctx, tg.file).forEach((f) => files.add(f));
    }
    for (const f of files) {
      const fa = f === ctx.file ? a : ws.fileAnalysis(f, ctx.openText);
      if (!fa) continue;
      const fctx = { ...ctx, file: f, text: fa.text };
      const ext = ws.externalSymbols(fctx, fa);
      if (path.resolve(f) === path.resolve(tg.file || ctx.file)) add(f, tg.field.line, { s: tg.field.col, e: tg.field.col + tg.field.name.length }, true);
      for (const { tok, toks, i, line } of ws.wordTokens(fa)) {
        if (!tok.member || !sameName(tok.text, tg.field.name)) continue;
        const owner = toks[i - 2];
        const os = owner && owner.t === 'word' && ws.lookup(fctx, fa, owner.text, line, ext);
        const ost = os && os.type && ws.structureNamed(fctx, fa, os.type, ext);
        if (ost && sameName(ost.struct.name, st.name)) add(f, line, tok);
      }
    }
    return out;
  }
  if (tg.kind !== 'symbol') return out;
  const s = tg.sym;
  const declFile = s.file || ctx.file;
  const da = declFile === ctx.file ? a : ws.fileAnalysis(declFile, ctx.openText);
  if (!da) return out;
  if (s.scope === 'param' || s.scope === 'local') {
    for (const { tok, line } of ws.wordTokens(da, s.routine.line, s.routine.endLine)) {
      if (!tok.member && sameName(tok.text, s.name)) add(declFile, line, tok, line === s.line && tok.s === s.col);
    }
    return out;
  }
  // A declaration of a file: its own uses, then the files that include its module.
  const scanFile = (file, fa, qualifier) => {
    const hidden = shadowingRoutines(fa, s.name);
    const ownDecl = path.resolve(file) === path.resolve(declFile);
    // Another file with its own declaration of the name sees that one, not this.
    const redeclared = !ownDecl && fa.syms.some((x) => !x.local && sameName(x.name, s.name) && x.kind !== 'module');
    for (const { tok, toks, i, line } of ws.wordTokens(fa)) {
      if (!sameName(tok.text, s.name)) continue;
      if (tok.member) {
        const owner = toks[i - 2];
        if (qualifier && owner && owner.t === 'word' && sameName(owner.text, qualifier)) add(file, line, tok);
        continue;
      }
      if (redeclared || hidden.some(([f, t]) => line >= f && line <= t)) continue;
      if (isLabelToken(toks, i)) continue;
      add(file, line, tok, ownDecl && line === s.line && tok.s === s.col);
    }
  };
  const mod = ws.moduleName(da);
  scanFile(declFile, da, mod);
  if (s.vis === 'public' && mod) {
    const files = includers(ctx, declFile);
    // The document asked from, when it is outside the workspace folders but includes the module.
    const self = ctx.file || '';
    if (path.resolve(self || '.') !== path.resolve(declFile) && !files.some((f) => path.resolve(f) === path.resolve(self || '.'))) {
      const stem = path.basename(declFile).replace(/\.bas$/i, '');
      const inc = a.includes.find((i) => sameName(i.name.replace(/\.bas$/i, ''), stem));
      const resolved = inc && ws.resolveInclude(ctx, ctx.file, inc.name);
      if (resolved && path.resolve(resolved) === path.resolve(declFile)) scanFile(self, a, mod);
    }
    for (const f of files) {
      const fa = ws.fileAnalysis(f, ctx.openText);
      if (fa) scanFile(f, fa, mod);
    }
  }
  return out;
}

/** References to the name at `pos`: [{ file, range }]. */
function references(ctx, pos, includeDeclaration) {
  const a = ws.analyze(ctx.text);
  const tg = targetAt(ctx, a, pos);
  if (!tg || tg.kind === 'keyword' || tg.kind === 'module') return [];
  return occurrences(ctx, a, tg).filter((o) => includeDeclaration !== false || !o.decl).map(({ file, range }) => ({ file, range }));
}

/** Highlights of the name at `pos` in its own document: [{ range, kind: 'write' | 'read' | 'text' }]. */
function highlights(ctx, pos) {
  const a = ws.analyze(ctx.text);
  const tg = targetAt(ctx, a, pos);
  if (!tg || tg.kind === 'keyword') return [];
  if (tg.kind === 'module') {
    const out = [];
    for (const { tok, line } of ws.wordTokens(a)) if (!tok.member && sameName(tok.text, tg.mod.name)) out.push({ range: tokRange(line, tok), kind: 'text' });
    return out;
  }
  const own = (f) => (!f && !ctx.file) || (!!f && !!ctx.file && path.resolve(f) === path.resolve(ctx.file));
  return occurrences(ctx, a, tg)
    .filter((o) => own(o.file))
    .map((o) => {
      if (o.decl) return { range: o.range, kind: 'write' };
      const toks = code(a.lines[o.range.start.line]);
      const i = toks.findIndex((t) => t.s === o.range.start.character);
      // `x = ...` at the start of a statement writes x.
      const next = toks[i + 1];
      const write = i >= 0 && toks[i].stmtStart && isPunct(next, '=');
      return { range: o.range, kind: write ? 'write' : 'read' };
    });
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Checks that the name at `pos` can be renamed: { range, placeholder } or { error }. */
function prepareRename(ctx, pos) {
  const a = ws.analyze(ctx.text);
  const tg = targetAt(ctx, a, pos);
  const why = renameBlocker(ctx, tg);
  if (why) return { error: why };
  return { range: tokRange(pos.line, tg.tok), placeholder: tg.tok.text };
}

function renameBlocker(ctx, tg) {
  if (!tg) return 'Nothing to rename here.';
  if (tg.kind === 'keyword') return `\`${tg.canon}\` is a reserved word.`;
  if (tg.kind === 'register' || tg.kind === 'bit') return `\`${tg.tok.text}\` is a name of the device.`;
  if (tg.kind === 'module') return 'A module is renamed by renaming its file and its `Module` line.';
  const file = tg.kind === 'symbol' ? tg.sym.file : tg.kind === 'field' ? tg.file : ctx.file;
  if (tg.kind === 'symbol' && (tg.sym.kind === 'program' || tg.sym.kind === 'module')) return 'A module is renamed by renaming its file and its `Module` line.';
  if (file && ctx.file && path.resolve(file) !== path.resolve(ctx.file)) {
    if (ws.isEmbedded(file)) return `\`${tg.tok.text}\` is declared in the library built into basil.`;
    if (!ws.inWorkspace(ctx, file)) return `\`${tg.tok.text}\` is declared in ${file}, outside the workspace: open that folder to rename it.`;
  }
  return '';
}

/** Renames the name at `pos` to `newName`: { changes: { [file]: [{ range, newText }] } } or { error }. */
function rename(ctx, pos, newName) {
  const a = ws.analyze(ctx.text);
  const tg = targetAt(ctx, a, pos);
  const why = renameBlocker(ctx, tg);
  if (why) return { error: why };
  newName = String(newName || '').trim();
  if (!IDENT.test(newName)) return { error: `\`${newName}\` is not a name: letters, digits and _, starting with a letter or _.` };
  if (KEYWORDS.has(newName.toLowerCase()) && !CONTEXTUAL.some((c) => sameName(c, newName))) return { error: `\`${newName}\` is a reserved word.` };
  const info = ws.deviceInfo(ctx, a);
  if (info && (info.regs.has(newName.toLowerCase()) || info.bits.has(newName.toLowerCase())) && tg.kind !== 'field' && tg.kind !== 'label') return { error: `\`${newName}\` is a register or bit of ${info.device}.` };
  const occ = occurrences(ctx, a, tg);
  if (!sameName(newName, tg.tok.text)) {
    // A clash in the same scope would change what other names mean.
    if (tg.kind === 'symbol') {
      // Wherever the name is used, the new name must not already mean something there (a parameter or local of that
      // routine, a declaration of that file, a routine of a module it includes): the use would bind to it instead.
      const exts = new Map(); // file -> its external symbols, computed once per file
      for (const o of occ) {
        const fa = !o.file || o.file === ctx.file ? a : ws.fileAnalysis(o.file, ctx.openText);
        if (!fa) continue;
        const fctx = { ...ctx, file: o.file || ctx.file, text: fa.text };
        if (!exts.has(fctx.file)) exts.set(fctx.file, ws.externalSymbols(fctx, fa));
        const other = ws.lookup(fctx, fa, newName, o.range.start.line, exts.get(fctx.file));
        if (other) {
          const where = other.scope === 'param' ? `a parameter of \`${other.routine.name}\`` : other.scope === 'local' ? `a local of \`${other.routine.name}\`` : other.scope === 'external' ? `\`${other.name}\` of module ${other.module || path.basename(other.file || '')}` : `declared on line ${other.line + 1}`;
          return { error: `\`${newName}\` is already ${where}, where \`${tg.tok.text}\` is used (${path.basename(o.file || 'this file')}:${o.range.start.line + 1}).` };
        }
      }
    }
    if (tg.kind === 'label') {
      if (labelsAround(a, tg.line).some((l) => sameName(l.name, newName))) return { error: `The label \`${newName}\` already exists in this routine.` };
    } else if (tg.kind === 'field') {
      if ((tg.struct.fields || []).some((f) => sameName(f.name, newName))) return { error: `\`${tg.struct.name}\` already has a field \`${newName}\`.` };
    } else {
      const s = tg.sym;
      const da = s.file && s.file !== ctx.file ? ws.fileAnalysis(s.file, ctx.openText) : a;
      const clash = s.scope === 'param' || s.scope === 'local'
        ? ws.paramDecls(da, s.routine).some((p) => sameName(p.name, newName)) || da.syms.some((x) => sameName(x.name, newName) && (!x.local || (x.line > s.routine.line && x.line <= s.routine.endLine)))
        : da.syms.some((x) => !x.local && sameName(x.name, newName));
      if (clash) return { error: `\`${newName}\` is already declared where \`${tg.tok.text}\` is visible.` };
    }
  }
  const changes = {};
  for (const o of occ) {
    const f = o.file || ctx.file || '';
    (changes[f] = changes[f] || []).push({ range: o.range, newText: newName });
  }
  return { changes };
}

// --- symbols and links --------------------------------------------------------------------------

/** The document's outline: [{ name, detail, kind, range, selectionRange, children }]. */
function documentSymbols(ctx) {
  const a = ws.analyze(ctx.text);
  const out = [];
  for (const s of a.syms) {
    if (s.local) continue;
    const end = Math.min(s.endLine, a.src.length - 1);
    const children = (s.fields || []).map((f) => ({ name: f.name, detail: f.type, kind: 'field', range: rng(f.line, 0, (a.src[f.line] || '').length), selectionRange: declRange(f), children: [] }));
    out.push({ name: s.name, detail: s.returns ? `As ${s.returns}` : s.kind, kind: KIND_OF[s.kind] || 'variable', range: { start: { line: s.line, character: 0 }, end: { line: end, character: (a.src[end] || '').length } }, selectionRange: declRange(s), children });
  }
  return out;
}

/** True when the letters of `query` appear in `name` in order (case ignored). */
function fuzzy(name, query) {
  const n = name.toLowerCase();
  let i = 0;
  for (const c of query.toLowerCase()) {
    i = n.indexOf(c, i);
    if (i < 0) return false;
    i += 1;
  }
  return true;
}

/**
 * Declarations of the project and the library matching `query`: [{ name, kind, file, range, container }], at most 500,
 * names starting with the query first, then names holding it, then the other fuzzy matches.
 */
function workspaceSymbols(ctx, query) {
  const out = [];
  const files = new Set(ws.projectFiles(ctx));
  for (const m of ws.libModules(ctx)) files.add(m.file);
  const q = (query || '').toLowerCase();
  const rank = (name) => (!q ? 0 : name.toLowerCase().startsWith(q) ? 0 : name.toLowerCase().includes(q) ? 1 : 2);
  const buckets = [[], [], []];
  for (const f of files) {
    const fa = ws.fileAnalysis(f, ctx.openText);
    if (!fa) continue;
    const mod = ws.moduleName(fa);
    for (const s of fa.syms) {
      if (s.local || s.kind === 'program' || (q && !fuzzy(s.name, q))) continue;
      buckets[rank(s.name)].push({ name: s.name, kind: KIND_OF[s.kind] || 'variable', file: f, range: declRange(s), container: mod || path.basename(f) });
    }
    if (buckets[0].length >= 500) break; // enough of the best kind
  }
  return out.concat(...buckets).slice(0, 500);
}

/** `Include "name"` links: [{ range, file }]. */
function documentLinks(ctx) {
  const a = ws.analyze(ctx.text);
  const out = [];
  for (const inc of a.includes) {
    const file = ws.resolveInclude(ctx, ctx.file, inc.name);
    if (file) out.push({ range: rng(inc.line, inc.col, inc.col + inc.name.length), file });
  }
  return out;
}

module.exports = {
  MODIFIERS, KIND_OF, targetAt, hover, completion, signatureHelp, definition, references, highlights, prepareRename, rename,
  documentSymbols, workspaceSymbols, documentLinks, symbolDoc, moduleDoc, isLabelToken, labelsAround, occurrences, fuzzy,
};
