#!/usr/bin/env node
'use strict';
// Language server for the basil PIC BASIC compiler, used by the Zed extension (any LSP client can run it).
// Node standard library only. The language logic lives in ../../vscode-extension/src and is shared with the VS Code
// extension, so both editors give the same hover, completion, navigation, quick fixes and formatting.
//
// Settings (initialization_options, or `settings` sent with workspace/didChangeConfiguration), all optional:
//   compilerPath "basil", compilerArgs [], diagnostics "onChange" | "onSave" | "off", devicesPath "",
//   autoCorrectKeywords true, autoCorrectDeviceNames true, formatIndentation true, checkModules true,
//   explainInHover true, inlayHints { parameterNames: "literals" | "all" | "off", codeSize: true }

const fs = require('fs');
const path = require('path');
const url = require('url');

const core = path.join(__dirname, '../../vscode-extension/src');
const ws = require(path.join(core, 'workspace'));
const F = require(path.join(core, 'features'));
const { foldingRanges } = require(path.join(core, 'folding'));
const S = require(path.join(core, 'semantic'));
const { inlayHints } = require(path.join(core, 'inlay'));
const { formatEdits, rangeFormatEdits, onTypeEdits } = require(path.join(core, 'format'));
const { DiagnosticStore, Checker, explain } = require(path.join(core, 'compiler'));
const { quickFixes } = require(path.join(core, 'quickfix'));

// --- settings and state ----------------------------------------------------------------------------

const DEFAULTS = {
  compilerPath: 'basil', compilerArgs: [], diagnostics: 'onChange', devicesPath: '', autoCorrectKeywords: true, autoCorrectDeviceNames: true,
  formatIndentation: true, checkModules: true, explainInHover: true, inlayHints: { parameterNames: 'literals', codeSize: true },
};
let settings = JSON.parse(JSON.stringify(DEFAULTS));
let folders = [];
let clientCaps = {};
const docs = new Map(); // uri -> { text, version }

function applySettings(o) {
  if (!o || typeof o !== 'object') return;
  // Accept `{ basil: {...} }` as well as the settings themselves.
  const s = o.basil && typeof o.basil === 'object' ? o.basil : o;
  for (const k of Object.keys(DEFAULTS)) {
    if (s[k] === undefined || s[k] === null) continue;
    settings[k] = k === 'inlayHints' && typeof s[k] === 'object' ? { ...settings.inlayHints, ...s[k] } : s[k];
  }
}

const uriToPath = (u) => {
  try {
    return u.startsWith('file:') ? url.fileURLToPath(u) : '';
  } catch {
    return '';
  }
};
const pathToUri = (p) => url.pathToFileURL(p).href;

/** The open document's text for a path, or undefined. Documents are matched by path, not by the spelling of their URI. */
function openText(file) {
  for (const [uri, d] of docs) if (uriToPath(uri) === file) return d.text;
  return undefined;
}

/** The URI the client uses for an open file (its own spelling), else one made from the path. */
function uriFor(file) {
  for (const uri of docs.keys()) if (uriToPath(uri) === file) return uri;
  return pathToUri(file);
}

function context(uri) {
  const d = docs.get(uri);
  const file = uriToPath(uri);
  const text = d ? d.text : file ? (openText(file) !== undefined ? openText(file) : ws.textOf(file)) : '';
  return { file, text: text || '', folders, settings, openText, fence: 'basil' };
}
function contextOfFile(file) {
  const t = openText(file);
  return { file, text: t !== undefined ? t : ws.textOf(file) || '', folders, settings, openText, fence: 'basil' };
}

// --- transport -------------------------------------------------------------------------------------

function send(msg) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...msg });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
const reply = (id, result) => send({ id, result });
const replyError = (id, code, message) => send({ id, error: { code, message } });
const notify = (method, params) => send({ method, params });
let nextId = 1;
const request = (method, params) => send({ id: `basil-${nextId++}`, method, params });

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const m = /Content-Length: *(\d+)/i.exec(buf.slice(0, end).toString('ascii'));
    if (!m) {
      buf = buf.slice(end + 4);
      continue;
    }
    const len = +m[1];
    if (buf.length < end + 4 + len) return;
    const body = buf.slice(end + 4, end + 4 + len).toString('utf8');
    buf = buf.slice(end + 4 + len);
    let msg;
    try {
      msg = JSON.parse(body);
    } catch (e) {
      process.stderr.write(`basil-lsp: bad message: ${e.message}\n`);
      continue;
    }
    dispatch(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('exit', () => checker.cleanup());

// --- diagnostics -----------------------------------------------------------------------------------

const SEVERITY = { error: 1, warning: 2 };

function toLspDiagnostic(d) {
  return {
    range: d.range,
    severity: SEVERITY[d.severity] || 1,
    code: d.code,
    source: 'basil',
    message: d.via ? `${d.message}\n(found checking ${path.basename(d.via)})` : d.message,
    relatedInformation: d.notes.map((n) => ({ location: { uri: pathToUri(n.file), range: { start: { line: n.line, character: n.character }, end: { line: n.line, character: n.character } } }, message: n.message })),
  };
}

const store = new DiagnosticStore((file, diags) => notify('textDocument/publishDiagnostics', { uri: uriFor(file), diagnostics: diags.map(toLspDiagnostic) }));
const checker = new Checker({
  settings: () => settings,
  context: contextOfFile,
  openFiles: () => [...docs.keys()].map(uriToPath).filter(Boolean),
  store,
  tmpTag: 'zed',
  onMissing: (exe) => notify('window/showMessage', { type: 2, message: `basil-lsp: cannot run "${exe}". Put basil on PATH or set compilerPath in the basil-lsp initialization_options.` }),
});

// --- conversions -----------------------------------------------------------------------------------

const SYMBOL_KIND = { module: 2, namespace: 3, class: 5, method: 6, property: 7, field: 8, function: 12, variable: 13, constant: 14, enumMember: 22, struct: 23, event: 24 };
const COMPLETION_KIND = { text: 1, method: 2, function: 3, field: 5, variable: 6, class: 7, module: 9, property: 10, value: 12, keyword: 14, snippet: 15, file: 17, enumMember: 20, constant: 21, struct: 22, event: 23, type: 25 };
const HIGHLIGHT_KIND = { text: 1, read: 2, write: 3 };
const md = (value) => (value ? { kind: 'markdown', value } : undefined);
const location = (l) => ({ uri: uriFor(l.file), range: l.range });
/** A location from a request on document `uri`: an unsaved buffer's own places come back with file ''. */
const locationIn = (uri) => (l) => ({ uri: l.file ? uriFor(l.file) : uri, range: l.range });
const inside = (r, p) => (p.line > r.start.line || (p.line === r.start.line && p.character >= r.start.character)) && (p.line < r.end.line || (p.line === r.end.line && p.character <= r.end.character));

function documentSymbol(s) {
  return { name: s.name, detail: s.detail, kind: SYMBOL_KIND[s.kind] || 13, range: s.range, selectionRange: s.selectionRange, children: s.children.map(documentSymbol) };
}

function editOptions(o) {
  return {
    insertSpaces: o ? o.insertSpaces !== false : true,
    tabSize: (o && o.tabSize) || 4,
    indent: settings.formatIndentation !== false,
    caseCorrect: settings.autoCorrectKeywords !== false,
  };
}
const namesFor = (ctx) => (settings.autoCorrectDeviceNames === false ? undefined : ws.deviceNames(ctx));

// --- requests --------------------------------------------------------------------------------------

async function hover(params) {
  const ctx = context(params.textDocument.uri);
  const h = F.hover(ctx, params.position);
  const parts = h ? [h.contents] : [];
  let range = h && h.range;
  if (settings.explainInHover !== false && ctx.file) {
    const here = store.merged(ctx.file).filter((d) => inside(d.range, params.position));
    const codes = [...new Set(here.map((d) => d.code))];
    for (const code of codes) {
      const text = await explain(settings.compilerPath, code);
      if (text) {
        const [head, ...rest] = text.split('\n');
        parts.push(`**${head.trim()}**\n\n${rest.join('\n').trim()}\n\n*basil --explain ${code}*`);
      }
    }
    if (!range && here.length) range = here[0].range;
  }
  return parts.length ? { contents: { kind: 'markdown', value: parts.join('\n\n---\n\n') }, range } : null;
}

function completion(params) {
  const ctx = context(params.textDocument.uri);
  const snippets = !!(clientCaps.textDocument && clientCaps.textDocument.completion && clientCaps.textDocument.completion.completionItem && clientCaps.textDocument.completion.completionItem.snippetSupport);
  const items = F.completion(ctx, params.position).map((i) => {
    const out = { label: i.label, kind: COMPLETION_KIND[i.kind] || 1, detail: i.detail, documentation: md(i.documentation), sortText: i.sortText };
    if (i.insertText && snippets) Object.assign(out, { insertText: i.insertText, insertTextFormat: 2 });
    return out;
  });
  return { isIncomplete: false, items };
}

function signatureHelp(params) {
  const s = F.signatureHelp(context(params.textDocument.uri), params.position);
  if (!s) return null;
  return { signatures: [{ label: s.label, documentation: md(s.documentation), parameters: s.parameters.map((p) => ({ label: p })) }], activeSignature: 0, activeParameter: s.activeParameter };
}

function codeActions(params) {
  const only = params.context && params.context.only;
  if (only && !only.some((k) => k === 'quickfix' || 'quickfix'.startsWith(k + '.') || k === '')) return [];
  const ctx = context(params.textDocument.uri);
  const out = [];
  for (const d of (params.context && params.context.diagnostics) || []) {
    if (d.source && d.source !== 'basil') continue;
    for (const fix of quickFixes(ctx.text, { range: d.range, code: d.code, message: d.message })) {
      out.push({ title: fix.title, kind: 'quickfix', diagnostics: [d], isPreferred: fix.isPreferred, edit: { changes: { [params.textDocument.uri]: fix.edits } } });
    }
  }
  return out;
}

function renameResult(r, uri) {
  if (r.error) throw Object.assign(new Error(r.error), { lspCode: -32803 });
  const changes = {};
  for (const [file, edits] of Object.entries(r.changes)) changes[file ? uriFor(file) : uri] = edits;
  return { changes };
}

function inlay(params) {
  const ctx = context(params.textDocument.uri);
  const opts = settings.inlayHints || {};
  return inlayHints(ctx, params.range, { parameterNames: opts.parameterNames || 'literals', codeSize: opts.codeSize !== false }).map((h) => ({
    position: h.position,
    label: h.label,
    kind: h.kind === 'parameter' ? 2 : undefined,
    tooltip: h.tooltip,
    paddingLeft: !!h.paddingLeft,
    paddingRight: !!h.paddingRight,
  }));
}

const REQUESTS = {
  initialize(params) {
    clientCaps = params.capabilities || {};
    applySettings(params.initializationOptions);
    folders = (params.workspaceFolders || []).map((f) => uriToPath(f.uri)).filter(Boolean);
    if (!folders.length && params.rootUri) folders = [uriToPath(params.rootUri)].filter(Boolean);
    if (!folders.length && params.rootPath) folders = [params.rootPath];
    return {
      capabilities: {
        positionEncoding: 'utf-16',
        textDocumentSync: { openClose: true, change: 1, save: { includeText: false } },
        completionProvider: { triggerCharacters: ['.', '"'] },
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [','] },
        definitionProvider: true,
        referencesProvider: true,
        documentHighlightProvider: true,
        documentSymbolProvider: true,
        workspaceSymbolProvider: true,
        codeActionProvider: { codeActionKinds: ['quickfix'] },
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true,
        documentOnTypeFormattingProvider: { firstTriggerCharacter: '\n', moreTriggerCharacter: [' ', '(', ')', ',', ':', '=', '.'] },
        renameProvider: { prepareProvider: true },
        foldingRangeProvider: true,
        documentLinkProvider: { resolveProvider: false },
        semanticTokensProvider: { legend: { tokenTypes: S.TOKEN_TYPES, tokenModifiers: S.TOKEN_MODIFIERS }, full: true, range: false },
        inlayHintProvider: { resolveProvider: false },
        workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
      },
      serverInfo: { name: 'basil-lsp', version: '0.2.0' },
    };
  },
  shutdown: () => null,
  'textDocument/hover': hover,
  'textDocument/completion': completion,
  'textDocument/signatureHelp': signatureHelp,
  'textDocument/definition': (p) => F.definition(context(p.textDocument.uri), p.position).map(locationIn(p.textDocument.uri)),
  'textDocument/references': (p) => F.references(context(p.textDocument.uri), p.position, !p.context || p.context.includeDeclaration !== false).map(locationIn(p.textDocument.uri)),
  'textDocument/documentHighlight': (p) => F.highlights(context(p.textDocument.uri), p.position).map((h) => ({ range: h.range, kind: HIGHLIGHT_KIND[h.kind] || 1 })),
  'textDocument/prepareRename': (p) => {
    const r = F.prepareRename(context(p.textDocument.uri), p.position);
    if (r.error) throw Object.assign(new Error(r.error), { lspCode: -32803 });
    return r;
  },
  'textDocument/rename': (p) => renameResult(F.rename(context(p.textDocument.uri), p.position, p.newName), p.textDocument.uri),
  'textDocument/documentSymbol': (p) => F.documentSymbols(context(p.textDocument.uri)).map(documentSymbol),
  'workspace/symbol': (p) => F.workspaceSymbols({ file: '', text: '', folders, settings, openText }, p.query || '').map((s) => ({ name: s.name, kind: SYMBOL_KIND[s.kind] || 13, location: location(s), containerName: s.container })),
  'textDocument/foldingRange': (p) => foldingRanges(ws.analyze(context(p.textDocument.uri).text).lines),
  'textDocument/documentLink': (p) => F.documentLinks(context(p.textDocument.uri)).map((l) => ({ range: l.range, target: uriFor(l.file) })),
  'textDocument/semanticTokens/full': (p) => ({ data: S.encode(S.semanticTokens(context(p.textDocument.uri))) }),
  'textDocument/inlayHint': inlay,
  'textDocument/codeAction': codeActions,
  'textDocument/formatting': (p) => {
    const ctx = context(p.textDocument.uri);
    return formatEdits(ctx.text, { ...editOptions(p.options), names: namesFor(ctx) });
  },
  'textDocument/rangeFormatting': (p) => {
    const ctx = context(p.textDocument.uri);
    return rangeFormatEdits(ctx.text, p.range, { ...editOptions(p.options), names: namesFor(ctx) });
  },
  'textDocument/onTypeFormatting': (p) => {
    const ctx = context(p.textDocument.uri);
    return onTypeEdits(ctx.text, p.position, p.ch, { ...editOptions(p.options), names: namesFor(ctx) });
  },
};

const NOTIFICATIONS = {
  initialized() {
    // Rebuilt listings change the code-size hints: watch them, if the client lets the server ask.
    const w = clientCaps.workspace || {};
    if (w.didChangeWatchedFiles && w.didChangeWatchedFiles.dynamicRegistration) {
      request('client/registerCapability', { registrations: [{ id: 'basil-listings', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '**/*.lst' }] } }] });
    }
  },
  exit: () => {
    checker.cleanup();
    process.exit(0);
  },
  'textDocument/didOpen'(p) {
    docs.set(p.textDocument.uri, { text: p.textDocument.text, version: p.textDocument.version });
    checker.request(uriToPath(p.textDocument.uri), false);
  },
  'textDocument/didChange'(p) {
    const d = docs.get(p.textDocument.uri);
    const last = p.contentChanges[p.contentChanges.length - 1];
    if (!last) return;
    docs.set(p.textDocument.uri, { text: last.text, version: p.textDocument.version });
    if (d) checker.request(uriToPath(p.textDocument.uri), true);
  },
  'textDocument/didSave': (p) => checker.request(uriToPath(p.textDocument.uri), false),
  'textDocument/didClose'(p) {
    docs.delete(p.textDocument.uri);
    checker.forget(uriToPath(p.textDocument.uri));
  },
  'workspace/didChangeConfiguration'(p) {
    applySettings(p && p.settings);
    // A buffer with unsaved edits is checked as typed (a copy of it), so its problems keep their places.
    for (const [uri, d] of docs) {
      const file = uriToPath(uri);
      if (file) checker.request(file, d.text !== ws.textOf(file));
    }
  },
  'workspace/didChangeWorkspaceFolders'(p) {
    const removed = new Set(((p.event && p.event.removed) || []).map((f) => uriToPath(f.uri)));
    folders = folders.filter((f) => !removed.has(f)).concat(((p.event && p.event.added) || []).map((f) => uriToPath(f.uri)).filter(Boolean));
  },
  'workspace/didChangeWatchedFiles'() {
    const w = clientCaps.workspace || {};
    if (w.inlayHint && w.inlayHint.refreshSupport) request('workspace/inlayHint/refresh', null);
  },
};

async function dispatch(msg) {
  const { id, method, params } = msg;
  if (!method) return; // a response to one of our requests
  if (id === undefined) {
    const h = NOTIFICATIONS[method];
    if (h) {
      try {
        h(params || {});
      } catch (e) {
        process.stderr.write(`basil-lsp: ${method}: ${e.stack}\n`);
      }
    }
    return;
  }
  const h = REQUESTS[method];
  if (!h) return replyError(id, -32601, `method not found: ${method}`);
  try {
    reply(id, await h(params || {}));
  } catch (e) {
    if (e.lspCode) replyError(id, e.lspCode, e.message);
    else {
      process.stderr.write(`basil-lsp: ${method}: ${e.stack}\n`);
      replyError(id, -32603, e.message);
    }
  }
}
