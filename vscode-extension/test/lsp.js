'use strict';
// Drives the language server the Zed extension starts (zed-extension/lsp/basil-lsp.js) over stdio, as an editor
// would. The diagnostics part runs basil (`BASIL` or `basil` on PATH) and is skipped when it cannot be run.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const url = require('url');

const root = path.join(__dirname, '../..');
const server = path.join(root, 'zed-extension/lsp/basil-lsp.js');
const basil = process.env.BASIL || 'basil';
const haveBasil = cp.spawnSync(basil, ['--version']).status === 0;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'basil-lsp-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const util = `Module Util
' Adds two bytes.
Public Function AddSat(ByVal a As Byte, ByVal b As Byte) As Byte
    Result = a + b
End Function
`;
const main = `Program Main
Device = 18F27Q10
Clock = 8
Include "util"

Structure TPoint
    X As Byte
    Y As Byte
End Structure

Dim p As TPoint
Dim total As Byte

Sub Move(ByVal dx As Byte)
    p.X = AddSat(p.X, dx)
End Sub

total = 0
Move(3)
total = AddSat(total, 1)
`;
fs.writeFileSync(path.join(tmp, 'util.bas'), util);
fs.writeFileSync(path.join(tmp, 'main.bas'), main);
const uri = (f) => url.pathToFileURL(path.join(tmp, f)).href;

// --- a small LSP client -------------------------------------------------------------------------------
/** Starts the server: { req, notify, waitFor, notes, serverRequests, proc }. */
function startServer() {
  const proc = cp.spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  let nextId = 1;
  const pending = new Map();
  const notes = [];
  const serverRequests = [];
  let wake = () => {};
  const send = (m) => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...m });
    proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  proc.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const len = +/Content-Length: *(\d+)/i.exec(buf.slice(0, end).toString())[1];
      if (buf.length < end + 4 + len) return;
      const m = JSON.parse(buf.slice(end + 4, end + 4 + len).toString('utf8'));
      buf = buf.slice(end + 4 + len);
      if (m.id !== undefined && !m.method) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      } else if (m.id !== undefined) {
        serverRequests.push(m);
        send({ id: m.id, result: null });
      } else notes.push(m);
      wake();
    }
  });
  const req = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });
  const notify = (method, params) => send({ method, params });
  async function waitFor(pred, ms, what) {
    const t0 = Date.now();
    for (;;) {
      const hit = notes.find(pred);
      if (hit) return hit;
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => {
        wake = r;
        setTimeout(r, 100);
      });
    }
  }
  return { req, notify, waitFor, notes, serverRequests, proc };
}
const diagsOf = (file, pred) => (n) => n.method === 'textDocument/publishDiagnostics' && n.params.uri === uri(file) && (!pred || pred(n.params.diagnostics));
let srv;

(async () => {
  srv = startServer();
  const { req, notify, serverRequests } = srv;
  const init = await req('initialize', {
    processId: process.pid,
    rootUri: url.pathToFileURL(tmp).href,
    workspaceFolders: [{ uri: url.pathToFileURL(tmp).href, name: 'tmp' }],
    capabilities: {
      textDocument: { completion: { completionItem: { snippetSupport: true } } },
      workspace: { didChangeWatchedFiles: { dynamicRegistration: true }, inlayHint: { refreshSupport: true } },
    },
    initializationOptions: { compilerPath: basil, compilerArgs: ['-L', path.join(root, 'lib')], devicesPath: path.join(root, 'devices'), diagnostics: 'onChange' },
  });
  const caps = init.result.capabilities;
  for (const k of ['hoverProvider', 'definitionProvider', 'referencesProvider', 'renameProvider', 'codeActionProvider', 'semanticTokensProvider', 'inlayHintProvider', 'foldingRangeProvider', 'documentOnTypeFormattingProvider', 'signatureHelpProvider', 'workspaceSymbolProvider', 'documentHighlightProvider', 'documentLinkProvider']) assert.ok(caps[k], k);
  notify('initialized', {});
  notify('textDocument/didOpen', { textDocument: { uri: uri('main.bas'), languageId: 'basil', version: 1, text: main } });
  const doc = { uri: uri('main.bas') };
  const L = main.split('\n');
  const pos = (line, word, n) => {
    let c = -1;
    for (let k = 0; k <= (n || 0); k += 1) c = L[line].indexOf(word, c + 1);
    return { line, character: c + 1 };
  };

  let r = await req('textDocument/hover', { textDocument: doc, position: pos(14, 'AddSat') });
  assert.ok(r.result.contents.value.includes('```basil\nAddSat(ByVal a As Byte, ByVal b As Byte) As Byte'), 'hover');
  r = await req('textDocument/completion', { textDocument: doc, position: { line: 14, character: L[14].indexOf('p.') + 2 } });
  assert.deepStrictEqual(r.result.items.map((i) => [i.label, i.kind]), [['X', 5], ['Y', 5]]);
  r = await req('textDocument/completion', { textDocument: doc, position: { line: 17, character: 0 } });
  const move = r.result.items.find((i) => i.label === 'Move');
  assert.deepStrictEqual([move.kind, move.insertText, move.insertTextFormat], [2, 'Move(${1:dx})$0', 2]);
  assert.strictEqual(r.result.items.find((i) => i.label === 'PORTB').kind, 5);
  assert.strictEqual(r.result.items.find((i) => i.label === 'While').kind, 14);
  r = await req('textDocument/signatureHelp', { textDocument: doc, position: { line: 14, character: L[14].indexOf(', dx') + 2 } });
  assert.deepStrictEqual([r.result.signatures[0].label, r.result.activeParameter, r.result.signatures[0].parameters[1].label], ['AddSat(ByVal a As Byte, ByVal b As Byte) As Byte', 1, [24, 39]]);
  r = await req('textDocument/definition', { textDocument: doc, position: pos(14, 'AddSat') });
  assert.deepStrictEqual([r.result[0].uri, r.result[0].range.start], [uri('util.bas'), { line: 2, character: 16 }]);
  r = await req('textDocument/references', { textDocument: doc, position: pos(14, 'AddSat'), context: { includeDeclaration: true } });
  assert.deepStrictEqual(r.result.map((l) => `${path.basename(url.fileURLToPath(l.uri))}:${l.range.start.line}`), ['util.bas:2', 'main.bas:14', 'main.bas:19']);
  r = await req('textDocument/documentHighlight', { textDocument: doc, position: pos(17, 'total') });
  assert.deepStrictEqual(r.result.map((h) => `${h.range.start.line}:${h.kind}`), ['11:3', '17:3', '19:3', '19:2']);
  r = await req('textDocument/prepareRename', { textDocument: doc, position: pos(1, 'Device') });
  assert.ok(r.error && /reserved word/.test(r.error.message), 'prepareRename refuses a keyword');
  r = await req('textDocument/prepareRename', { textDocument: doc, position: pos(11, 'total') });
  assert.deepStrictEqual(r.result, { range: { start: { line: 11, character: 4 }, end: { line: 11, character: 9 } }, placeholder: 'total' });
  r = await req('textDocument/rename', { textDocument: doc, position: pos(14, 'AddSat'), newName: 'Plus' });
  assert.deepStrictEqual(Object.keys(r.result.changes).sort(), [uri('main.bas'), uri('util.bas')].sort());
  r = await req('textDocument/rename', { textDocument: doc, position: pos(11, 'total'), newName: 'Move' });
  assert.ok(r.error && /already declared/.test(r.error.message), 'rename clash');
  r = await req('textDocument/documentSymbol', { textDocument: doc });
  assert.deepStrictEqual(r.result.map((s) => [s.name, s.kind]), [['Main', 2], ['TPoint', 23], ['p', 13], ['total', 13], ['Move', 6]]);
  assert.deepStrictEqual(r.result[1].children.map((c) => [c.name, c.kind]), [['X', 8], ['Y', 8]]);
  r = await req('workspace/symbol', { query: 'AddS' });
  assert.ok(r.result.some((s) => s.name === 'AddSat' && s.location.uri === uri('util.bas') && s.containerName === 'Util'));
  r = await req('textDocument/foldingRange', { textDocument: doc });
  assert.deepStrictEqual(r.result.map((f) => `${f.startLine}-${f.endLine}`), ['5-7', '13-14']);
  r = await req('textDocument/semanticTokens/full', { textDocument: doc });
  assert.ok(r.result.data.length > 0 && r.result.data.length % 5 === 0, 'semantic tokens');
  r = await req('textDocument/inlayHint', { textDocument: doc, range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } } });
  assert.deepStrictEqual(r.result.map((h) => `${h.position.line}:${h.label}:${h.kind}`), ['18:dx::2', '19:b::2']);
  r = await req('textDocument/documentLink', { textDocument: doc });
  assert.deepStrictEqual(r.result.map((l) => l.target), [uri('util.bas')]);
  // Formatting and on-type formatting (keyword case as you type, indentation on Enter)
  notify('textDocument/didOpen', { textDocument: { uri: uri('fmt.bas'), languageId: 'basil', version: 1, text: 'sub a()\nif x then\ny = 1\nend if\nend sub\n' } });
  r = await req('textDocument/formatting', { textDocument: { uri: uri('fmt.bas') }, options: { tabSize: 2, insertSpaces: true } });
  assert.ok(r.result.some((e) => e.newText === 'Sub') && r.result.some((e) => e.newText === '    '), 'formatting');
  notify('textDocument/didOpen', { textDocument: { uri: uri('typ.bas'), languageId: 'basil', version: 1, text: 'dim x as byte' } });
  r = await req('textDocument/onTypeFormatting', { textDocument: { uri: uri('typ.bas') }, position: { line: 0, character: 4 }, ch: ' ', options: { tabSize: 4, insertSpaces: true } });
  assert.deepStrictEqual(r.result.map((e) => e.newText), ['Dim', 'As', 'Byte']);
  // Quick fixes from a diagnostic the client sends back
  notify('textDocument/didOpen', { textDocument: { uri: uri('qf.bas'), languageId: 'basil', version: 1, text: 'Dim counter As Byte\ncountr = 5\n' } });
  const diag = { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } }, severity: 1, code: 'E-UNDECLARED', source: 'basil', message: '`countr` is not declared\nhelp: did you mean `counter`?' };
  r = await req('textDocument/codeAction', { textDocument: { uri: uri('qf.bas') }, range: diag.range, context: { diagnostics: [diag] } });
  assert.deepStrictEqual(r.result.map((a) => [a.title, a.kind, a.isPreferred]), [['Change to `counter`', 'quickfix', true]]);
  assert.deepStrictEqual(r.result[0].edit.changes[uri('qf.bas')], [{ range: diag.range, newText: 'counter' }]);
  r = await req('textDocument/codeAction', { textDocument: { uri: uri('qf.bas') }, range: diag.range, context: { diagnostics: [diag], only: ['refactor'] } });
  assert.deepStrictEqual(r.result, []);
  // The server asked to watch listings, for the code-size hints.
  assert.ok(serverRequests.some((m) => m.method === 'client/registerCapability' && m.params.registrations[0].registerOptions.watchers[0].globPattern === '**/*.lst'));
  notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uri('main.lst'), type: 2 }] });
  r = await req('shutdown', null);
  assert.ok(serverRequests.some((m) => m.method === 'workspace/inlayHint/refresh'), 'a new listing refreshes the hints');

  notify('exit');
  if (haveBasil) await runDiagnostics();
  else console.log(`lsp: ${basil} not found, diagnostics skipped`);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('lsp ok');
})().catch((e) => {
  console.error(e);
  if (srv) srv.proc.kill();
  process.exit(1);
});

/** A second server session for the parts that run basil: diagnostics, explanations, typing, modules. */
async function runDiagnostics() {
  srv = startServer();
  const { req, notify, waitFor, notes } = srv;
  const bad = 'Program Bad\nDevice = 18F27Q10\nDim counter As Byte\ncountr = 5\n';
  fs.writeFileSync(path.join(tmp, 'bad.bas'), bad);
  await req('initialize', { processId: process.pid, workspaceFolders: [{ uri: url.pathToFileURL(tmp).href, name: 'tmp' }], capabilities: {}, initializationOptions: { compilerPath: basil, diagnostics: 'onChange' } });
  notify('initialized', {});
  notify('textDocument/didOpen', { textDocument: { uri: uri('bad.bas'), languageId: 'basil', version: 1, text: bad } });
  const n = await waitFor(diagsOf('bad.bas', (d) => d.length > 0), 30000, 'diagnostics of bad.bas');
  const d = n.params.diagnostics[0];
  assert.deepStrictEqual([d.code, d.severity, d.source, d.range], ['E-UNDECLARED', 1, 'basil', { start: { line: 3, character: 0 }, end: { line: 3, character: 6 } }]);
  assert.ok(d.message.includes('help: did you mean `counter`?'), d.message);
  let r = await req('textDocument/hover', { textDocument: { uri: uri('bad.bas') }, position: { line: 3, character: 2 } });
  assert.ok(r.result && r.result.contents.value.includes('E-UNDECLARED') && r.result.contents.value.includes('basil --explain E-UNDECLARED'), 'the explanation is in the hover');
  notes.length = 0;
  notify('textDocument/didChange', { textDocument: { uri: uri('bad.bas'), version: 2 }, contentChanges: [{ text: bad.replace('countr', 'counter') }] });
  await waitFor(diagsOf('bad.bas', (x) => x.length === 0), 30000, 'cleared diagnostics');
  assert.ok(!fs.readdirSync(tmp).some((f) => f.includes('-tmp.bas')), 'the temporary copy is removed');
  // A module is checked through the program beside it that includes it.
  const broken = util.replace('Result = a + b', 'Result = a + bb');
  fs.writeFileSync(path.join(tmp, 'util.bas'), broken);
  notify('textDocument/didOpen', { textDocument: { uri: uri('util.bas'), languageId: 'basil', version: 1, text: broken } });
  const m = await waitFor(diagsOf('util.bas', (x) => x.length > 0), 30000, 'diagnostics of the module');
  assert.ok(m.params.diagnostics[0].message.includes('bb') && m.params.diagnostics[0].message.includes('found checking main.bas'), m.params.diagnostics[0].message);
  notify('textDocument/didClose', { textDocument: { uri: uri('util.bas') } });
  await waitFor(diagsOf('util.bas', (x) => x.length === 0), 5000, 'closing clears the module');
  // Program and module both open: the program's own check reports the module's mistake too. Fixing and saving the
  // module must clear it from both, not leave the program's old finding behind.
  notes.length = 0;
  notify('textDocument/didOpen', { textDocument: { uri: uri('main.bas'), languageId: 'basil', version: 1, text: main } });
  await waitFor(diagsOf('util.bas', (x) => x.length > 0), 30000, 'the program reports the module');
  notify('textDocument/didOpen', { textDocument: { uri: uri('util.bas'), languageId: 'basil', version: 1, text: broken } });
  await new Promise((r) => setTimeout(r, 1500));
  notes.length = 0;
  fs.writeFileSync(path.join(tmp, 'util.bas'), util);
  notify('textDocument/didChange', { textDocument: { uri: uri('util.bas'), version: 2 }, contentChanges: [{ text: util }] });
  notify('textDocument/didSave', { textDocument: { uri: uri('util.bas') } });
  await waitFor(diagsOf('util.bas', (x) => x.length === 0), 30000, 'the fixed module is clear');
  await new Promise((r) => setTimeout(r, 2000));
  const last = notes.filter(diagsOf('util.bas')).pop();
  assert.deepStrictEqual(last.params.diagnostics, [], 'no stale finding from the program');
  // Typing in a module (not saved) does not put the saved file's problems on the edited text.
  fs.writeFileSync(path.join(tmp, 'util.bas'), broken);
  notify('textDocument/didSave', { textDocument: { uri: uri('util.bas') } });
  await waitFor(diagsOf('util.bas', (x) => x.length > 0), 30000, 'the broken module again');
  // Let that check finish publishing (the module, then the open program it ran) before watching for more.
  for (let seen = -1; seen !== notes.length; ) {
    seen = notes.length;
    await new Promise((r) => setTimeout(r, 800));
  }
  notes.length = 0;
  notify('textDocument/didChange', { textDocument: { uri: uri('util.bas'), version: 3 }, contentChanges: [{ text: "' one\n' two\n" + util }] });
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepStrictEqual(notes.filter(diagsOf('util.bas')), [], 'no check of an unsaved module');
  fs.writeFileSync(path.join(tmp, 'util.bas'), util);

  // A folder name the client spells unescaped in its URI ([ and ]): the buffer is still what is checked, and the
  // problems come back under the client's own spelling.
  const odd = path.join(tmp, 'basil [old]');
  fs.mkdirSync(odd);
  fs.writeFileSync(path.join(odd, 'p.bas'), 'Program P\nDevice = 18F27Q10\nDim counter As Byte\ncounter = 5\n');
  const oddUri = 'file://' + odd.split(path.sep).map((x) => x.replace(/ /g, '%20')).join('/') + '/p.bas';
  notify('textDocument/didOpen', { textDocument: { uri: oddUri, languageId: 'basil', version: 1, text: 'Program P\nDevice = 18F27Q10\nDim counter As Byte\ncounter = 5\n' } });
  await waitFor((n) => n.method === 'textDocument/publishDiagnostics' && n.params.uri === oddUri, 30000, 'diagnostics under the client\'s URI');
  notes.length = 0;
  notify('textDocument/didChange', { textDocument: { uri: oddUri, version: 2 }, contentChanges: [{ text: 'Program P\nDevice = 18F27Q10\nDim counter As Byte\ncountr = 5\n' }] });
  const typed = await waitFor((n) => n.method === 'textDocument/publishDiagnostics' && n.params.uri === oddUri && n.params.diagnostics.length > 0, 30000, 'a check of the unsaved buffer');
  assert.strictEqual(typed.params.diagnostics[0].code, 'E-UNDECLARED');
  r = await req('shutdown', null);
  notify('exit');
}
