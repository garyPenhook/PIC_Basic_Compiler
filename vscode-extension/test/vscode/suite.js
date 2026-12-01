'use strict';
// Runs inside VS Code (see run.js): the extension's providers through VS Code's own commands, on the project
// run.js wrote into the opened folder.
const assert = require('assert');
const path = require('path');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

exports.run = async function run() {
  const dir = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const uri = (f) => vscode.Uri.file(path.join(dir, f));
  const exec = (cmd, ...args) => vscode.commands.executeCommand(cmd, ...args);
  const main = uri('main.bas');
  const doc = await vscode.workspace.openTextDocument(main);
  await vscode.window.showTextDocument(doc);
  await until(() => vscode.extensions.getExtension('garypenhook.picbasic').isActive, 20000, 'activation');
  assert.strictEqual(doc.languageId, 'picbasic');
  const L = doc.getText().split('\n');
  const pos = (line, word, n) => {
    let c = -1;
    for (let k = 0; k <= (n || 0); k += 1) c = L[line].indexOf(word, c + 1);
    assert.ok(c >= 0, `${word} on line ${line}`);
    return new vscode.Position(line, c + 1);
  };
  const results = [];
  const check = async (name, fn) => {
    await fn();
    results.push(name);
  };

  await check('hover', async () => {
    const h = await exec('vscode.executeHoverProvider', main, pos(14, 'AddSat'));
    const text = h.map((x) => x.contents.map((c) => c.value || c).join('')).join('');
    assert.ok(text.includes('AddSat(ByVal a As Byte, ByVal b As Byte) As Byte') && text.includes('Adds two bytes.'), text);
  });
  await check('completion after a structure variable', async () => {
    const c = await exec('vscode.executeCompletionItemProvider', main, new vscode.Position(14, L[14].indexOf('p.') + 2), '.');
    const labels = c.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
    assert.ok(labels.includes('X') && labels.includes('Y'), labels.slice(0, 20).join(','));
  });
  await check('call snippet', async () => {
    const c = await exec('vscode.executeCompletionItemProvider', main, new vscode.Position(17, 0));
    const move = c.items.find((i) => i.label === 'Move');
    assert.ok(move && move.insertText && move.insertText.value === 'Move(${1:dx})$0', JSON.stringify(move && move.insertText));
  });
  await check('signature help', async () => {
    const s = await exec('vscode.executeSignatureHelpProvider', main, new vscode.Position(14, L[14].indexOf(', dx') + 2), ',');
    assert.deepStrictEqual([s.signatures[0].label, s.activeParameter], ['AddSat(ByVal a As Byte, ByVal b As Byte) As Byte', 1]);
  });
  await check('definition', async () => {
    const d = await exec('vscode.executeDefinitionProvider', main, pos(14, 'AddSat'));
    const l = d[0].uri ? d[0] : { uri: d[0].targetUri, range: d[0].targetRange };
    assert.deepStrictEqual([path.basename(l.uri.fsPath), l.range.start.line], ['util.bas', 2]);
  });
  await check('references', async () => {
    const r = await exec('vscode.executeReferenceProvider', main, pos(14, 'AddSat'));
    assert.deepStrictEqual(r.map((l) => `${path.basename(l.uri.fsPath)}:${l.range.start.line}`).sort(), ['main.bas:14', 'main.bas:19', 'util.bas:2']);
  });
  await check('highlights', async () => {
    const h = await exec('vscode.executeDocumentHighlights', main, pos(17, 'total'));
    assert.deepStrictEqual(h.map((x) => x.range.start.line), [11, 17, 19, 19]);
  });
  await check('rename', async () => {
    const e = await exec('vscode.executeDocumentRenameProvider', main, pos(14, 'AddSat'), 'Plus');
    assert.deepStrictEqual(e.entries().map(([u, edits]) => `${path.basename(u.fsPath)}:${edits.length}`).sort(), ['main.bas:2', 'util.bas:1']);
    await assert.rejects(Promise.resolve(exec('vscode.prepareRename', main, pos(1, 'Device'))), /reserved word/);
  });
  await check('outline', async () => {
    const s = await exec('vscode.executeDocumentSymbolProvider', main);
    assert.deepStrictEqual(s.map((x) => x.name), ['Main', 'TPoint', 'p', 'total', 'Move']);
    assert.deepStrictEqual(s[1].children.map((x) => x.name), ['X', 'Y']);
  });
  await check('workspace symbols', async () => {
    const s = await exec('vscode.executeWorkspaceSymbolProvider', 'AddSat');
    assert.ok(s.some((x) => x.name === 'AddSat' && path.basename(x.location.uri.fsPath) === 'util.bas'));
  });
  await check('folding', async () => {
    const f = await exec('vscode.executeFoldingRangeProvider', main);
    assert.deepStrictEqual(f.map((x) => `${x.start}-${x.end}`), ['5-7', '13-14']);
  });
  await check('semantic tokens', async () => {
    const legend = await exec('vscode.provideDocumentSemanticTokensLegend', main);
    const t = await exec('vscode.provideDocumentSemanticTokens', main);
    assert.ok(legend.tokenTypes.includes('parameter') && t.data.length > 0 && t.data.length % 5 === 0);
  });
  await check('inlay hints', async () => {
    const h = await exec('vscode.executeInlayHintProvider', main, new vscode.Range(0, 0, 20, 0));
    assert.deepStrictEqual(h.map((x) => `${x.position.line}:${typeof x.label === 'string' ? x.label : x.label.map((p) => p.value).join('')}`), ['18:dx:', '19:b:']);
  });
  await check('links', async () => {
    const l = await exec('vscode.executeLinkProvider', main);
    assert.deepStrictEqual(l.map((x) => path.basename(x.target.fsPath)), ['util.bas']);
  });
  await check('formatting', async () => {
    const f = uri('fmt.bas');
    const fdoc = await vscode.workspace.openTextDocument(f);
    // VS Code reduces a formatter's edits to minimal ones, so compare the text they give.
    const t = await exec('vscode.executeFormatOnTypeProvider', f, new vscode.Position(2, 0), '\n', { tabSize: 4, insertSpaces: true });
    const typed = new vscode.WorkspaceEdit();
    typed.set(f, t);
    assert.ok(await vscode.workspace.applyEdit(typed));
    assert.strictEqual(fdoc.getText(), 'sub a()\n    If x Then\n        \nend if\nend sub\n', 'Enter: the finished line corrected and re-indented, the new line indented');
    const e = await exec('vscode.executeFormatDocumentProvider', f, { tabSize: 4, insertSpaces: true });
    const we = new vscode.WorkspaceEdit();
    we.set(f, e);
    assert.ok(await vscode.workspace.applyEdit(we));
    assert.strictEqual(fdoc.getText(), 'Sub a()\n    If x Then\n\n    End If\nEnd Sub\n');
  });
  await check('Enter with the default settings', async () => {
    // The extension turns format on type on for .bas files; Enter after a lower-case line corrects and levels it and
    // indents the new line, in one edit.
    const f = uri('enter.bas');
    const edoc = await vscode.workspace.openTextDocument(f);
    const ed = await vscode.window.showTextDocument(edoc);
    assert.strictEqual(vscode.workspace.getConfiguration('editor', { uri: f, languageId: 'picbasic' }).get('formatOnType'), true);
    ed.selection = new vscode.Selection(1, 9, 1, 9);
    await exec('type', { text: '\n' });
    await until(() => edoc.getText().startsWith('Sub a()\n    If x Then\n        \n'), 5000, `Enter: ${JSON.stringify(edoc.getText())}`);
  });
  await check('diagnostics with quick fixes and explanations', async () => {
    const bad = uri('bad.bas');
    const bdoc = await vscode.workspace.openTextDocument(bad);
    await vscode.window.showTextDocument(bdoc);
    const ds = await until(() => vscode.languages.getDiagnostics(bad).filter((d) => d.source === 'basil').length && vscode.languages.getDiagnostics(bad), 30000, 'diagnostics');
    const d = ds.find((x) => (x.code.value || x.code) === 'E-UNDECLARED');
    assert.ok(d && d.code.target && d.code.target.scheme === 'picbasic-explain', 'code links to the explanation');
    const actions = await exec('vscode.executeCodeActionProvider', bad, d.range);
    const titles = actions.map((a) => a.title);
    assert.ok(titles.includes('Change to `counter`') && titles.includes('Explain E-UNDECLARED'), titles.join(' | '));
    const fix = actions.find((a) => a.title === 'Change to `counter`');
    assert.ok(await vscode.workspace.applyEdit(fix.edit));
    assert.ok(bdoc.getText().includes('counter = 5'));
    const ex = await vscode.workspace.openTextDocument(d.code.target);
    assert.ok(ex.getText().includes('E-UNDECLARED'), ex.getText().slice(0, 200));
    await bdoc.save();
    await until(() => vscode.languages.getDiagnostics(bad).filter((x) => x.source === 'basil' && x.severity === vscode.DiagnosticSeverity.Error).length === 0, 30000, 'cleared after the fix is saved');
  });
  await check('commands', async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of ['picbasic.explain', 'picbasic.doctor', 'picbasic.showListing', 'picbasic.buildRelease', 'picbasic.program']) assert.ok(all.includes(c), c);
  });
  console.log(`vscode ok: ${results.join(', ')}`);
};
