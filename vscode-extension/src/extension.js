'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

// The language logic is in pure modules shared with the Zed language server (zed-extension/lsp/basil-lsp.js); this
// file converts between them and the VS Code API, and holds the commands, project and debugging support.
const { scan, caseEdits } = require('./scanner');
const { deviceOf, devicesAbove } = require('./devicenames');
const ws = require('./workspace');
const F = require('./features');
const { foldingRanges } = require('./folding');
const S = require('./semantic');
const { inlayHints } = require('./inlay');
const { loadListing } = require('./listing');
const { formatEdits, rangeFormatEdits, onTypeEdits } = require('./format');
const { DiagnosticStore, Checker, explain, runBasil } = require('./compiler');
const { quickFixes } = require('./quickfix');
const proj = require('./project');

const LANG = 'picbasic';
const EXPLAIN = 'picbasic-explain';
const cfg = (scope) => vscode.workspace.getConfiguration('picbasic', scope);

// --- conversions -------------------------------------------------------------------------------------

const toPos = (p) => new vscode.Position(p.line, p.character);
const toRange = (r) => new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
const fromPos = (p) => ({ line: p.line, character: p.character });
const fromRange = (r) => ({ start: fromPos(r.start), end: fromPos(r.end) });
const toEdit = (e) => vscode.TextEdit.replace(toRange(e.range), e.newText);
const toLocation = (l) => new vscode.Location(vscode.Uri.file(l.file), toRange(l.range));
/** A location in `doc` or another file: an unsaved document's own places come back with file ''. */
const toLocationIn = (doc) => (l) => new vscode.Location(l.file ? vscode.Uri.file(l.file) : doc.uri, toRange(l.range));
const md = (text) => (text ? new vscode.MarkdownString(text) : undefined);

const CK = vscode.CompletionItemKind;
const COMPLETION_KIND = {
  text: CK.Text, method: CK.Method, function: CK.Function, field: CK.Field, variable: CK.Variable, class: CK.Class, module: CK.Module,
  property: CK.Property, value: CK.Value, keyword: CK.Keyword, snippet: CK.Snippet, file: CK.File, enumMember: CK.EnumMember,
  constant: CK.Constant, struct: CK.Struct, event: CK.Event, type: CK.TypeParameter,
};
const SK = vscode.SymbolKind;
const SYMBOL_KIND = {
  module: SK.Module, namespace: SK.Namespace, class: SK.Class, method: SK.Method, property: SK.Property, field: SK.Field, function: SK.Function,
  variable: SK.Variable, constant: SK.Constant, enumMember: SK.EnumMember, struct: SK.Struct, event: SK.Event,
};
const FOLD_KIND = { comment: vscode.FoldingRangeKind.Comment, imports: vscode.FoldingRangeKind.Imports, region: vscode.FoldingRangeKind.Region };

/** The settings the shared modules read. */
function settings(scope) {
  const c = cfg(scope);
  return {
    compilerPath: c.get('compilerPath') || 'basil',
    compilerArgs: c.get('compilerArgs', []),
    devicesPath: c.get('devicesPath') || '',
    diagnostics: c.get('diagnostics'),
    checkModules: c.get('checkModules', true),
  };
}

/** The text of an open document for a path, or undefined. */
function openText(file) {
  const d = vscode.workspace.textDocuments.find((x) => x.uri.scheme === 'file' && x.uri.fsPath === file);
  return d ? d.getText() : undefined;
}

const folders = () => (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);

/** The shared modules' view of a document. */
function ctxOf(doc) {
  return { file: doc.uri.scheme === 'file' ? doc.uri.fsPath : '', text: doc.getText(), folders: folders(), settings: settings(doc.uri), openText, fence: LANG };
}
function ctxOfFile(file) {
  const t = openText(file);
  return { file, text: t !== undefined ? t : ws.textOf(file), folders: folders(), settings: settings(vscode.Uri.file(file)), openText, fence: LANG };
}

// --- keyword case ------------------------------------------------------------------------------------

/** Register and bit names of the document's `Device`, or undefined when off or not found. */
function deviceNames(doc) {
  if (!cfg(doc.uri).get('autoCorrectDeviceNames')) return undefined;
  return ws.deviceNames(ctxOf(doc));
}

/** Keyword and device-name corrections for a whole document: [{ line, s, e, text }]. */
function docCaseEdits(doc) {
  return caseEdits(scan(doc.getText()), deviceNames(doc));
}
const caseRange = (e) => new vscode.Range(e.line, e.s, e.line, e.e);

let applying = false;

/** Corrects the word completed by a just-typed separator. */
function onTyped(ev) {
  if (applying || !cfg(ev.document.uri).get('autoCorrectKeywords')) return;
  const doc = ev.document;
  if (doc.languageId !== LANG || ev.contentChanges.length === 0) return;
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document !== doc) return;
  // With format on type, Enter is handled by the on-type formatter, which corrects the finished line and indents in one
  // edit (another edit above the cursor would make VS Code drop the formatter's). The scope names the language so the
  // extension's own `[picbasic]` default is seen.
  const formatter = vscode.workspace.getConfiguration('editor', { uri: doc.uri, languageId: doc.languageId }).get('formatOnType');

  // Lines that received a typed separator (a single non-word character, or a newline).
  const lines = new Set();
  for (const ch of ev.contentChanges) {
    if (ch.rangeLength > 0 && ch.text === '') continue; // deletion
    if (ch.text.length === 0 || ch.text.length > 12) continue; // paste or auto-indent only: left to the formatter
    if (/^[A-Za-z0-9_$%#]$/.test(ch.text)) continue; // still inside a word
    if (formatter && ch.text.includes('\n')) continue;
    lines.add(ch.range.start.line);
  }
  if (lines.size === 0) return;

  const edits = docCaseEdits(doc).filter((e) => lines.has(e.line));
  // Only a word that ends at or before the typed separator; never one the cursor is inside.
  const sel = editor.selections.map((s) => s.active);
  const safe = edits.filter((e) => !sel.some((p) => p.line === e.line && p.character > e.s && p.character < e.e));
  if (safe.length === 0) return;
  applying = true;
  editor
    .edit((b) => safe.forEach((e) => b.replace(caseRange(e), e.text)), { undoStopBefore: false, undoStopAfter: false })
    .then(() => (applying = false), () => (applying = false));
}

// --- formatting ----------------------------------------------------------------------------------------

function formatOptions(doc, options) {
  return { insertSpaces: options.insertSpaces, tabSize: options.tabSize, indent: cfg(doc.uri).get('formatIndentation'), names: deviceNames(doc) };
}

const formatter = {
  provideDocumentFormattingEdits: (doc, options) => formatEdits(doc.getText(), formatOptions(doc, options)).map(toEdit),
  provideDocumentRangeFormattingEdits: (doc, range, options) => rangeFormatEdits(doc.getText(), fromRange(range), formatOptions(doc, options)).map(toEdit),
};

/** After Enter: indent the new line for the block it is in, re-level and correct the line just finished. */
const onTypeFormatter = {
  provideOnTypeFormattingEdits(doc, pos, ch, options) {
    const c = cfg(doc.uri);
    const o = { ...formatOptions(doc, options), indent: c.get('formatIndentation'), caseCorrect: c.get('autoCorrectKeywords') };
    return onTypeEdits(doc.getText(), fromPos(pos), ch, o).map(toEdit);
  },
};

// --- language features -----------------------------------------------------------------------------------

const outline = {
  provideDocumentSymbols(doc) {
    const conv = (s) => {
      const d = new vscode.DocumentSymbol(s.name, s.detail || '', SYMBOL_KIND[s.kind] || SK.Variable, toRange(s.range), toRange(s.selectionRange));
      d.children = s.children.map(conv);
      return d;
    };
    return F.documentSymbols(ctxOf(doc)).map(conv);
  },
};

const definition = { provideDefinition: (doc, pos) => F.definition(ctxOf(doc), fromPos(pos)).map(toLocationIn(doc)) };
const references = { provideReferences: (doc, pos, context) => F.references(ctxOf(doc), fromPos(pos), context.includeDeclaration).map(toLocationIn(doc)) };

const HL = { write: vscode.DocumentHighlightKind.Write, read: vscode.DocumentHighlightKind.Read, text: vscode.DocumentHighlightKind.Text };
const highlights = { provideDocumentHighlights: (doc, pos) => F.highlights(ctxOf(doc), fromPos(pos)).map((h) => new vscode.DocumentHighlight(toRange(h.range), HL[h.kind])) };

const renamer = {
  prepareRename(doc, pos) {
    const r = F.prepareRename(ctxOf(doc), fromPos(pos));
    if (r.error) throw new Error(r.error);
    return { range: toRange(r.range), placeholder: r.placeholder };
  },
  provideRenameEdits(doc, pos, newName) {
    const r = F.rename(ctxOf(doc), fromPos(pos), newName);
    if (r.error) throw new Error(r.error);
    const we = new vscode.WorkspaceEdit();
    for (const [file, edits] of Object.entries(r.changes)) for (const e of edits) we.replace(file ? vscode.Uri.file(file) : doc.uri, toRange(e.range), e.newText);
    return we;
  },
};

const hover = {
  provideHover(doc, pos) {
    const h = F.hover(ctxOf(doc), fromPos(pos));
    return h ? new vscode.Hover(md(h.contents), toRange(h.range)) : null;
  },
};

const completion = {
  provideCompletionItems(doc, pos) {
    return F.completion(ctxOf(doc), fromPos(pos)).map((i) => {
      const it = new vscode.CompletionItem(i.label, COMPLETION_KIND[i.kind] || CK.Text);
      it.detail = i.detail;
      it.documentation = md(i.documentation);
      it.sortText = i.sortText;
      if (i.insertText) it.insertText = i.insertTextFormat === 'snippet' ? new vscode.SnippetString(i.insertText) : i.insertText;
      return it;
    });
  },
};

const signatureHelp = {
  provideSignatureHelp(doc, pos) {
    const s = F.signatureHelp(ctxOf(doc), fromPos(pos));
    if (!s) return null;
    const sig = new vscode.SignatureInformation(s.label, md(s.documentation));
    sig.parameters = s.parameters.map((p) => new vscode.ParameterInformation(p));
    const help = new vscode.SignatureHelp();
    help.signatures = [sig];
    help.activeSignature = 0;
    help.activeParameter = s.activeParameter;
    return help;
  },
};

const folding = {
  provideFoldingRanges: (doc) => foldingRanges(ws.analyze(doc.getText()).lines).map((r) => new vscode.FoldingRange(r.startLine, r.endLine, FOLD_KIND[r.kind])),
};

const legend = new vscode.SemanticTokensLegend(S.TOKEN_TYPES, S.TOKEN_MODIFIERS);
const semantic = {
  provideDocumentSemanticTokens(doc) {
    const b = new vscode.SemanticTokensBuilder(legend);
    for (const t of S.semanticTokens(ctxOf(doc))) b.push(new vscode.Range(t.line, t.character, t.line, t.character + t.length), t.type, t.modifiers);
    return b.build();
  },
};

const inlayChanged = new vscode.EventEmitter();
const inlay = {
  onDidChangeInlayHints: inlayChanged.event,
  provideInlayHints(doc, range) {
    const c = cfg(doc.uri);
    const opts = { parameterNames: c.get('inlayHints.parameterNames', 'literals'), codeSize: c.get('inlayHints.codeSize', true) };
    return inlayHints(ctxOf(doc), fromRange(range), opts).map((h) => {
      const ih = new vscode.InlayHint(toPos(h.position), h.label, h.kind === 'parameter' ? vscode.InlayHintKind.Parameter : undefined);
      if (h.tooltip) ih.tooltip = h.tooltip;
      ih.paddingLeft = !!h.paddingLeft;
      ih.paddingRight = !!h.paddingRight;
      return ih;
    });
  },
};

const links = { provideDocumentLinks: (doc) => F.documentLinks(ctxOf(doc)).map((l) => new vscode.DocumentLink(toRange(l.range), vscode.Uri.file(l.file))) };

const workspaceSymbols = {
  provideWorkspaceSymbols(query) {
    const ctx = { file: '', text: '', folders: folders(), settings: settings(), openText };
    return F.workspaceSymbols(ctx, query).map((s) => new vscode.SymbolInformation(s.name, SYMBOL_KIND[s.kind] || SK.Variable, s.container, toLocation(s)));
  },
};

/** Quick fixes from the compiler's suggestions, and "Explain" for every basil diagnostic. */
const codeActions = {
  provideCodeActions(doc, range, context) {
    const out = [];
    for (const d of context.diagnostics) {
      if (d.source !== 'basil') continue;
      const code = d.code && typeof d.code === 'object' ? String(d.code.value) : String(d.code || '');
      for (const fix of quickFixes(doc.getText(), { range: fromRange(d.range), code, message: d.message })) {
        const a = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
        a.diagnostics = [d];
        a.isPreferred = fix.isPreferred;
        a.edit = new vscode.WorkspaceEdit();
        for (const e of fix.edits) a.edit.replace(doc.uri, toRange(e.range), e.newText);
        out.push(a);
      }
      if (code) {
        const a = new vscode.CodeAction(`Explain ${code}`, vscode.CodeActionKind.QuickFix);
        a.diagnostics = [d];
        a.command = { command: 'picbasic.explain', title: `Explain ${code}`, arguments: [code] };
        out.push(a);
      }
    }
    return out;
  },
};

// --- diagnostics, explanations, build ------------------------------------------------------------------

const diagnostics = vscode.languages.createDiagnosticCollection('basil');
const output = vscode.window.createOutputChannel('PIC BASIC');
const explainUri = (code) => vscode.Uri.parse(`${EXPLAIN}:/${code}.txt`);

function toVsDiagnostic(d) {
  const msg = d.via ? `${d.message}\n(found while checking ${path.basename(d.via)})` : d.message;
  const r = new vscode.Diagnostic(toRange(d.range), msg, d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
  r.code = { value: d.code, target: explainUri(d.code) };
  r.source = 'basil';
  if (d.notes.length) r.relatedInformation = d.notes.map((n) => new vscode.DiagnosticRelatedInformation(new vscode.Location(vscode.Uri.file(n.file), new vscode.Position(n.line, n.character)), n.message));
  return r;
}

const store = new DiagnosticStore((file, ds) => diagnostics.set(vscode.Uri.file(file), ds.map(toVsDiagnostic)));
const checker = new Checker({
  settings: () => settings(),
  context: ctxOfFile,
  openFiles: () => vscode.workspace.textDocuments.filter((d) => d.languageId === LANG && d.uri.scheme === 'file').map((d) => d.uri.fsPath),
  store,
  tmpTag: 'picbasic',
  onMissing: (exe) => vscode.window.showWarningMessage(`PIC BASIC: cannot run "${exe}". Set picbasic.compilerPath.`),
});

const checkable = (doc) => doc.languageId === LANG && doc.uri.scheme === 'file';

/** `basil --explain CODE` as a read-only document. */
const explainContent = {
  async provideTextDocumentContent(uri) {
    const code = path.basename(uri.path).replace(/\.txt$/, '');
    const text = await explain(cfg().get('compilerPath') || 'basil', code);
    return text ? `${text}\n` : `basil --explain ${code} gave no explanation (is picbasic.compilerPath right?)\n`;
  },
};

async function explainCommand(code) {
  if (typeof code !== 'string' || !code) {
    const ed = vscode.window.activeTextEditor;
    const here = ed && vscode.languages.getDiagnostics(ed.document.uri).find((d) => d.source === 'basil' && d.range.contains(ed.selection.active));
    const guess = here && (typeof here.code === 'object' ? String(here.code.value) : String(here.code || ''));
    code = await vscode.window.showInputBox({ title: 'Explain a basil diagnostic code', value: guess || '', placeHolder: 'E-TYPE, W-NARROW, ...' });
    if (!code) return;
  }
  const doc = await vscode.workspace.openTextDocument(explainUri(code.trim().toUpperCase()));
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: false });
}

async function doctorCommand() {
  output.show(true);
  output.appendLine('$ basil --doctor');
  const r = await runBasil(cfg().get('compilerPath') || 'basil', ['--doctor'], process.cwd(), 120000);
  if (r.missing) output.appendLine(`cannot run "${cfg().get('compilerPath') || 'basil'}": set picbasic.compilerPath`);
  else output.appendLine(r.out.trim());
}

/** Listings that may belong to a program: the build folder's first, then beside the source. */
function listingPaths(file) {
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file));
  return [path.join(dir, proj.OUTPUT_DIR, `${stem}.lst`), path.join(dir, `${stem}.lst`)];
}

/** Opens the program's listing beside the source, at the instructions of the current line when a debug build marked them. */
async function showListing() {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.languageId !== LANG || ed.document.uri.scheme !== 'file') {
    vscode.window.showWarningMessage('PIC BASIC: open a .bas file first.');
    return;
  }
  const file = ed.document.uri.fsPath;
  const lst = listingPaths(file).filter((p) => fs.existsSync(p)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
  if (!lst) {
    vscode.window.showWarningMessage('PIC BASIC: no listing yet. Build first (Ctrl+F7 marks each BASIC line in it).');
    return;
  }
  const doc = await vscode.workspace.openTextDocument(lst);
  const marker = `; ${path.basename(file)}:${ed.selection.active.line + 1}  `;
  const text = doc.getText();
  let at = text.indexOf(marker);
  if (at < 0) at = text.indexOf(marker.trimEnd() + '\n');
  const shown = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true });
  if (at >= 0) {
    const p = doc.positionAt(at);
    shown.selection = new vscode.Selection(p, p);
    shown.revealRange(new vscode.Range(p, p), vscode.TextEditorRevealType.AtTop);
  } else if (fs.statSync(lst).mtimeMs < fs.statSync(file).mtimeMs) {
    vscode.window.setStatusBarMessage('PIC BASIC: the listing is older than the source; rebuild', 4000);
  } else if (!text.includes(`; ${path.basename(file)}:`)) {
    vscode.window.setStatusBarMessage('PIC BASIC: build with Ctrl+F7 (-g) to mark each BASIC line in the listing', 4000);
  }
}

// --- status bar: target device, clock and the size of the last build -------------------------------------

const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
let statusTimer;
status.command = 'picbasic.pickDevice';

function updateStatus() {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.languageId !== LANG) {
    status.hide();
    return;
  }
  const a = ws.analyze(ed.document.getText());
  const device = deviceOf(a.lines);
  if (!device) {
    status.hide();
    return;
  }
  const clock = (/^\s*Clock\s*=\s*([0-9.]+)/im.exec(ed.document.getText()) || [])[1];
  let size = '';
  let tip = '';
  if (ed.document.uri.scheme === 'file') {
    const src = fs.existsSync(ed.document.uri.fsPath) ? fs.statSync(ed.document.uri.fsPath).mtimeMs : 0;
    const l = listingPaths(ed.document.uri.fsPath).map(loadListing).filter((x) => x && x.mtime >= src).sort((x, y) => y.mtime - x.mtime)[0];
    if (l) {
      size = ` · ${l.words} words`;
      tip = `\nLast build: ${l.words} words${l.unit === 2 ? ` (${l.words * 2} bytes)` : ''} of program memory (${path.basename(l.file)})`;
    }
  }
  status.text = `$(circuit-board) ${proj.basilDevice(device)}${clock ? ` · ${clock} MHz` : ''}${size}`;
  status.tooltip = `PIC BASIC target ${proj.basilDevice(device)}${clock ? `, Clock = ${clock}` : ''}${tip}\nClick to pick another device.`;
  status.show();
}

/** After a build: the size in the status bar and the code-size hints come from the new listing. */
function refreshAfterBuild() {
  updateStatus();
  inlayChanged.fire();
}

function compilerArgs(extra) {
  return [...extra, ...cfg().get('compilerArgs', [])];
}

function taskFor(file, mode) {
  const exe = cfg().get('compilerPath') || 'basil';
  // Build products go into output/ beside the source, not into the project root.
  const outArgs = mode === 'check' ? [] : ['-o', path.join(proj.OUTPUT_DIR, `${path.basename(file, path.extname(file))}.hex`)];
  const args = compilerArgs([...(mode === 'check' ? ['--check'] : mode === 'report' ? ['--report'] : mode === 'debug' ? ['-g'] : mode === 'simdebug' ? ['-g', '-O0', '--keep-vars'] : []), ...outArgs]);
  const exec = new vscode.ShellExecution(exe, [...args, { value: file, quoting: vscode.ShellQuoting.Strong }], { cwd: path.dirname(file) });
  const t = new vscode.Task({ type: 'picbasic', file, mode }, vscode.TaskScope.Workspace, `${mode === 'check' ? 'Check' : mode === 'report' ? 'Report' : mode === 'debug' ? 'Debug build' : mode === 'simdebug' ? 'Simulator debug build' : 'Build'} ${path.basename(file)}`, 'picbasic', exec, '$basil');
  t.group = mode === 'build' || mode === 'debug' || mode === 'simdebug' ? vscode.TaskGroup.Build : undefined;
  return t;
}

function activeBas() {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.languageId !== LANG) {
    vscode.window.showWarningMessage('PIC BASIC: open a .bas file first.');
    return null;
  }
  return ed.document.save().then(() => ed.document.uri.fsPath);
}

// --- project, programming and debugging -------------------------------------------------------

/** Where the compiler's device descriptions live, for the device catalog. */
function catalogDirs() {
  const dirs = [];
  const extra = cfg().get('devicesPath');
  if (extra) dirs.push(extra);
  for (const f of vscode.workspace.workspaceFolders || []) dirs.push(...devicesAbove(f.uri.fsPath));
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document.uri.scheme === 'file') dirs.push(...devicesAbove(path.dirname(ed.document.uri.fsPath)));
  // The compiler's own folder (a development build) and its built-in descriptions.
  const exe = ws.compilerExe(cfg().get('compilerPath'));
  if (exe) dirs.push(...devicesAbove(path.dirname(exe)));
  const emb = ws.embeddedDirs();
  if (emb) dirs.push(emb.devices);
  return dirs;
}

async function pickDevice(current) {
  const devices = proj.listDevices(catalogDirs());
  if (!devices.length) {
    vscode.window.showErrorMessage('PIC BASIC: no device descriptions found. Set picbasic.devicesPath.');
    return undefined;
  }
  const cur = proj.basilDevice(current);
  const pick = await vscode.window.showQuickPick(
    devices.map((d) => ({ label: d.name, description: d.family, detail: d.pack && `${d.pack} ${d.packVersion}`, picked: d.name === cur, device: d })),
    { title: 'Target Device', placeHolder: 'Search the device descriptions' }
  );
  return pick && pick.device;
}

/** The project of the active .bas file: its folder, settings and source. */
function activeProject() {
  const ed = vscode.window.activeTextEditor;
  let file = ed && ed.document.languageId === LANG && ed.document.uri.scheme === 'file' ? ed.document.uri.fsPath : null;
  const root = (vscode.workspace.workspaceFolders || [])[0];
  if (!file && root) {
    const dir = root.uri.fsPath;
    const src = proj.readSettings(dir).source;
    if (src && fs.existsSync(path.join(dir, src))) file = path.join(dir, src);
  }
  if (!file) {
    vscode.window.showErrorMessage('PIC BASIC: open a .bas file or a folder created by New Project.');
    return null;
  }
  const dir = path.dirname(file);
  const settings = proj.readSettings(dir);
  const device = deviceOf(scan(fs.readFileSync(file, 'utf8'))) || settings.device || '';
  return { dir, file, settings, device, name: path.basename(file, '.bas') };
}

function packOf(device) {
  return proj.listDevices(catalogDirs()).find((d) => d.name === proj.basilDevice(device));
}

async function newProject() {
  const parent = await vscode.window.showOpenDialog({ title: 'Parent folder for the new project', canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Select Folder' });
  if (!parent || !parent[0]) return;
  const name = await vscode.window.showInputBox({
    title: 'Project name',
    prompt: 'Becomes the folder, the .bas file and the output name',
    validateInput: (v) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.trim()) ? undefined : 'Letters, digits and underscores, starting with a letter.'),
  });
  if (!name) return;
  const device = await pickDevice('18F27Q10');
  if (!device) return;
  const clock = await vscode.window.showInputBox({ title: 'Oscillator frequency (Hz)', value: '4000000', validateInput: (v) => (/^\d+$/.test(v.trim()) ? undefined : 'Enter a whole number.') });
  if (!clock) return;
  const dir = path.join(parent[0].fsPath, name.trim());
  let source;
  try {
    source = proj.createProject(dir, { name: name.trim(), device: device.name, clockHz: Number(clock), pack: device });
  } catch (e) {
    vscode.window.showErrorMessage(`PIC BASIC: ${e.message}`);
    return;
  }
  const open = await vscode.window.showInformationMessage(`PIC BASIC: created ${name.trim()}`, 'Open Project');
  if (open) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), false);
  else await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(source));
}

async function pickTarget() {
  if (building) {
    vscode.window.showWarningMessage('PIC BASIC: a build is running; pick the device when it has finished.');
    return;
  }
  const p = activeProject();
  if (!p) return;
  const device = await pickDevice(p.device);
  if (!device) return;
  const text = fs.readFileSync(p.file, 'utf8');
  const next = /^(\s*device\s*=\s*)\w+/im.test(text) ? text.replace(/^(\s*device\s*=\s*)\w+/im, `$1${device.name}`) : `Device = ${device.name}\n${text}`;
  if (next !== text) {
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === p.file);
    if (open) {
      const all = new vscode.Range(0, 0, open.lineCount, 0);
      const we = new vscode.WorkspaceEdit();
      we.replace(open.uri, all, next);
      await vscode.workspace.applyEdit(we);
      await open.save();
    } else fs.writeFileSync(p.file, next);
  }
  proj.writeSettings(p.dir, (j) => ({ ...j, device: device.name }));
  const dbg = proj.readSettings(p.dir).debug || {};
  proj.updateLaunch(p.dir, { name: p.name, device: device.name, tool: dbg.tool, serial: dbg.serial, packName: device.pack, packVersion: device.packVersion });
  vscode.window.showInformationMessage(`PIC BASIC: target ${device.name}`);
}

async function connectedTools() {
  const sets = await Promise.all(['mplab-core-da.listConnectedTools', 'mplab-core-da.listConnectedKits'].map((c) => Promise.resolve(vscode.commands.executeCommand(c)).catch(() => [])));
  return proj.parseTools(sets);
}

async function pickTool() {
  const found = await connectedTools();
  const items = new Map();
  for (const t of found.length ? [{ tool: 'Simulator', description: 'Software simulator' }, ...found] : proj.FALLBACK_TOOLS.map((tool) => ({ tool }))) items.set(`${t.tool}\0${t.serial || ''}`, t);
  const pick = await vscode.window.showQuickPick([...items.values()].map((t) => ({ label: t.tool, description: t.serial ? `Serial ${t.serial}` : t.description, t })), {
    title: 'Programmer / Debugger',
    placeHolder: found.length ? 'Simulator or a connected Microchip tool' : 'No connected tools reported; choose one',
  });
  return pick && pick.t;
}

async function selectTool() {
  if (building) {
    vscode.window.showWarningMessage('PIC BASIC: a build is running; select the tool when it has finished.');
    return;
  }
  const p = activeProject();
  if (!p) return;
  const t = await pickTool();
  if (!t) return;
  const sim = t.tool === 'Simulator';
  proj.writeSettings(p.dir, (j) => {
    const entry = { tool: t.tool, ...(t.serial && !sim ? { serial: t.serial } : {}) };
    // The simulator cannot program a chip, so programming keeps its last hardware tool.
    return { ...j, debug: entry, programming: sim ? j.programming || { tool: 'PICkit 4' } : entry };
  });
  const dev = packOf(p.device);
  proj.updateLaunch(p.dir, { name: p.name, device: p.device, tool: t.tool, serial: t.serial, packName: dev && dev.pack, packVersion: dev && dev.packVersion });
  vscode.window.showInformationMessage(`PIC BASIC: ${t.tool}${t.serial ? ` (${t.serial})` : ''} for ${p.name}`);
}

/** Runs the build task, then copies the hex/elf/map into dist/. Resolves true on success. */
let building = false;
async function buildProject(kind) {
  const mode = kind === true ? 'debug' : kind === false ? 'build' : kind;
  if (building) {
    vscode.window.showWarningMessage('PIC BASIC: a build is already running.');
    return false;
  }
  const p = activeProject();
  if (!p) return false;
  building = true;
  try {
    return await runBuild(p, mode);
  } finally {
    building = false;
  }
}

async function runBuild(p, mode) {
  const debug = mode !== 'build';
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === p.file);
  if (doc) await doc.save();
  const task = taskFor(p.file, mode);
  let sub;
  const ended = new Promise((resolve) => {
    sub = vscode.tasks.onDidEndTaskProcess((e) => {
      if (e.execution.task.definition.file === p.file && e.execution.task.definition.type === 'picbasic') resolve(e.exitCode);
    });
  });
  await vscode.tasks.executeTask(task);
  const code = await ended;
  sub.dispose();
  if (code !== 0) return false;
  const copied = proj.collectArtifacts(p.file);
  const need = debug ? `${p.name}.elf` : `${p.name}.hex`;
  if (!copied.includes(need)) {
    vscode.window.showErrorMessage(`PIC BASIC: the build did not produce ${need}.`);
    return false;
  }
  output.appendLine(`PIC BASIC: dist/ now holds ${copied.join(', ')}`);
  refreshAfterBuild();
  return true;
}

async function programDevice() {
  const p = activeProject();
  if (!p) return;
  if (!(await buildProject(false))) return;
  let prog = p.settings.programming || {};
  if (!prog.tool || prog.tool === 'Simulator') {
    const t = await pickTool();
    if (!t) return;
    prog = { tool: t.tool, serial: t.serial };
  }
  if (prog.tool === 'Simulator') {
    vscode.window.showErrorMessage('PIC BASIC: the simulator cannot program a device. Select PICkit, ICD or Snap.');
    return;
  }
  const dev = packOf(p.device);
  const cfgLaunch = proj.launchConfig({ name: p.name, device: p.device, tool: prog.tool, serial: prog.serial, packName: dev && dev.pack, packVersion: dev && dev.packVersion, program: path.join(p.dir, 'dist', `${p.name}.hex`), programOnly: true });
  await vscode.debug.startDebugging(undefined, cfgLaunch);
}

const SIM_DEBUGGER = 'basil-local.basil-picsim-debug';

/** Builds with `-g -O0 --keep-vars` (routine boundaries and every variable kept) and debugs the result in picsim's basil-sim. */
async function debugInSimulator() {
  if (!vscode.extensions.getExtension(SIM_DEBUGGER)) {
    vscode.window.showErrorMessage('PIC BASIC: the "Basil PIC Simulator Debugger" extension is not installed (build its VSIX with picsim/scripts/package-vscode.py and set basilSim.adapterPath to basil-sim-dap).');
    return;
  }
  const p = activeProject();
  if (!p) return;
  if (!p.device) {
    vscode.window.showErrorMessage('PIC BASIC: the program has no Device line.');
    return;
  }
  if (!(await buildProject('simdebug'))) return;
  const stim = path.join(p.dir, `${p.name}.stim.toml`);
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p.file));
  const conf = proj.simLaunchConfig({ name: p.name, device: p.device, program: path.join(p.dir, 'dist', `${p.name}.hex`), stimulus: fs.existsSync(stim) ? stim : undefined, cwd: p.dir });
  await vscode.debug.startDebugging(folder, conf);
}

function activate(ctx) {
  const sel = { language: LANG };
  const reg = (d) => ctx.subscriptions.push(d);
  reg(diagnostics);
  reg(output);
  reg(status);
  reg(inlayChanged);
  reg(vscode.workspace.onDidChangeTextDocument((ev) => {
    onTyped(ev);
    if (checkable(ev.document) && ev.contentChanges.length) checker.request(ev.document.uri.fsPath, true);
    if (vscode.window.activeTextEditor && ev.document === vscode.window.activeTextEditor.document) {
      clearTimeout(statusTimer);
      statusTimer = setTimeout(updateStatus, 400);
    }
  }));
  reg(vscode.workspace.onWillSaveTextDocument((ev) => {
    if (ev.document.languageId === LANG && cfg(ev.document.uri).get('fixKeywordCaseOnSave')) ev.waitUntil(Promise.resolve(docCaseEdits(ev.document).map((e) => vscode.TextEdit.replace(caseRange(e), e.text))));
  }));
  reg(vscode.workspace.onDidSaveTextDocument((d) => {
    if (checkable(d)) checker.request(d.uri.fsPath, false);
    updateStatus();
  }));
  reg(vscode.workspace.onDidOpenTextDocument((d) => checkable(d) && checker.request(d.uri.fsPath, false)));
  reg(vscode.workspace.onDidCloseTextDocument((d) => checkable(d) && checker.forget(d.uri.fsPath)));
  reg(vscode.window.onDidChangeActiveTextEditor(updateStatus));
  reg(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('picbasic')) {
      inlayChanged.fire();
      // A document with unsaved edits is checked as typed (a copy of the buffer), so its squiggles keep their places.
      vscode.workspace.textDocuments.forEach((d) => checkable(d) && checker.request(d.uri.fsPath, d.isDirty));
    }
  }));
  // A new listing (any build, from the commands, a task or a terminal) changes the code-size hints and the status bar.
  const lst = vscode.workspace.createFileSystemWatcher('**/*.lst');
  reg(lst);
  reg(lst.onDidChange(refreshAfterBuild));
  reg(lst.onDidCreate(refreshAfterBuild));
  vscode.workspace.textDocuments.forEach((d) => checkable(d) && checker.request(d.uri.fsPath, false));
  updateStatus();

  reg(vscode.workspace.registerTextDocumentContentProvider(EXPLAIN, explainContent));
  reg(vscode.languages.registerDocumentFormattingEditProvider(sel, formatter));
  reg(vscode.languages.registerDocumentRangeFormattingEditProvider(sel, formatter));
  reg(vscode.languages.registerOnTypeFormattingEditProvider(sel, onTypeFormatter, '\n'));
  reg(vscode.languages.registerDocumentSymbolProvider(sel, outline));
  reg(vscode.languages.registerDefinitionProvider(sel, definition));
  reg(vscode.languages.registerReferenceProvider(sel, references));
  reg(vscode.languages.registerDocumentHighlightProvider(sel, highlights));
  reg(vscode.languages.registerRenameProvider(sel, renamer));
  reg(vscode.languages.registerHoverProvider(sel, hover));
  reg(vscode.languages.registerCompletionItemProvider(sel, completion, '.', '"'));
  reg(vscode.languages.registerSignatureHelpProvider(sel, signatureHelp, '(', ','));
  reg(vscode.languages.registerFoldingRangeProvider(sel, folding));
  reg(vscode.languages.registerDocumentSemanticTokensProvider(sel, semantic, legend));
  reg(vscode.languages.registerInlayHintsProvider(sel, inlay));
  reg(vscode.languages.registerDocumentLinkProvider(sel, links));
  reg(vscode.languages.registerWorkspaceSymbolProvider(workspaceSymbols));
  reg(vscode.languages.registerCodeActionsProvider(sel, codeActions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }));

  reg(vscode.commands.registerCommand('picbasic.fixKeywordCase', () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== LANG) return;
    const edits = docCaseEdits(ed.document);
    applying = true;
    ed.edit((b) => edits.forEach((e) => b.replace(caseRange(e), e.text))).then(() => {
      applying = false;
      vscode.window.setStatusBarMessage(`PIC BASIC: ${edits.length} name(s) corrected`, 3000);
    });
  }));
  for (const mode of ['check', 'build', 'report']) {
    reg(vscode.commands.registerCommand(`picbasic.${mode}`, async () => {
      const file = await activeBas();
      if (file) vscode.tasks.executeTask(taskFor(file, mode));
    }));
  }
  reg(vscode.commands.registerCommand('picbasic.explain', explainCommand));
  reg(vscode.commands.registerCommand('picbasic.doctor', doctorCommand));
  reg(vscode.commands.registerCommand('picbasic.showListing', showListing));
  reg(vscode.commands.registerCommand('picbasic.newProject', newProject));
  reg(vscode.commands.registerCommand('picbasic.pickDevice', pickTarget));
  reg(vscode.commands.registerCommand('picbasic.selectTool', selectTool));
  reg(vscode.commands.registerCommand('picbasic.buildRelease', () => buildProject(false)));
  reg(vscode.commands.registerCommand('picbasic.buildDebug', () => buildProject(true)));
  reg(vscode.commands.registerCommand('picbasic.debugSimulator', debugInSimulator));
  reg(vscode.commands.registerCommand('picbasic.program', programDevice));
  reg(vscode.commands.registerCommand('picbasic.showOutput', () => output.show()));
  reg(vscode.tasks.registerTaskProvider('picbasic', {
    provideTasks: () => {
      const ed = vscode.window.activeTextEditor;
      return ed && ed.document.languageId === LANG ? [taskFor(ed.document.uri.fsPath, 'build'), taskFor(ed.document.uri.fsPath, 'check')] : [];
    },
    resolveTask: (t) => (t.definition.file ? taskFor(t.definition.file, t.definition.mode || 'build') : undefined),
  }));
}

function deactivate() {
  checker.cleanup();
}

module.exports = { activate, deactivate };
