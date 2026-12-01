'use strict';
// Tests of the modules both editors share: quick fixes, folding, semantic tokens, inlay hints, the listing, navigation,
// rename, formatting and the diagnostics store. No compiler needed; `node test/lsp.js` runs the language server.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '../..');
const ws = require('../src/workspace');
const F = require('../src/features');
const { foldingRanges } = require('../src/folding');
const S = require('../src/semantic');
const { inlayHints, isLiteral } = require('../src/inlay');
const { parseListing } = require('../src/listing');
const { formatEdits, onTypeEdits } = require('../src/format');
const { parseOutput, tokenWidth, DiagnosticStore, includingProgram } = require('../src/compiler');
const { quickFixes, includeAnchor } = require('../src/quickfix');
const { CANONICAL } = require('../src/keywords');

/** Applies edits [{ range, newText }] to text. */
function apply(text, edits) {
  const lines = text.split('\n');
  const off = (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  const sorted = edits.slice().sort((x, y) => off(y.range.start) - off(x.range.start));
  let out = text;
  for (const e of sorted) out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
  return out;
}
const at = (text, line, word, n) => {
  const l = text.split('\n')[line];
  let c = -1;
  for (let k = 0; k <= (n || 0); k += 1) c = l.indexOf(word, c + 1);
  assert.ok(c >= 0, `${word} not on line ${line}`);
  return { line, character: c + 1 };
};

// --- the compiler still words its suggestions as the quick fixes read them -------------------------------------------
{
  const src = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
  const sema = src('sema.rs');
  const parser = src('parser.rs');
  const suggest = src('suggest.rs');
  assert.ok(suggest.includes('format!("did you mean `{a}`?")'), 'suggest.rs: did you mean');
  assert.ok(parser.includes('write `{close}` here to close the `{word}`') && parser.includes('is written `{}` here') && parser.includes('on line {}, closed by'), 'parser.rs: closers');
  assert.ok(sema.includes('write `Clock = {as_mhz}` for {mhz} Hz'), 'sema.rs: E-CLOCK');
  assert.ok(sema.includes("a register's bits are named on the register itself: write `{}.{}`") && sema.includes('the register is `{}`; its bits'), 'sema.rs: register bits');
  assert.ok(sema.includes('add `Include \\"{first}\\"` after `Device`') && sema.includes('add `Include \\"{1}\\"` to this file'), 'sema.rs: Include');
  assert.ok(sema.includes('compare the number: `x <> 0`') && sema.includes('compare the bit: '), 'sema.rs: E-COND');
  assert.ok(sema.includes('format!("{what}: {vt} may not fit in {target}; the value can be truncated")') && sema.includes('"assignment"'), 'sema.rs: W-NARROW');
  const mods = /const MODIFIER_NAMES: &\[&str\] = &\[([^\]]*)\]/.exec(sema)[1];
  assert.deepStrictEqual([...mods.matchAll(/"(\w+)"/g)].map((m) => m[1]), F.MODIFIERS, 'MODIFIERS differs from MODIFIER_NAMES in src/sema.rs');
  // Every reserved word is highlighted by the Zed grammar's queries.
  const hl = fs.readFileSync(path.join(root, 'zed-extension/languages/basil/highlights.scm'), 'utf8').toLowerCase();
  const words = new Set([...hl.matchAll(/"\^\(\?i\)([^"]*)\$"/g)].flatMap((m) => m[1].replace(/[()]/g, '').split('|')));
  for (const k of CANONICAL) assert.ok(words.has(k.toLowerCase()) || /^(program|module|sub|function|proc|interrupt|structure|const|end|exit)$/i.test(k), `highlights.scm lacks ${k}`);
}

// --- quick fixes ---------------------------------------------------------------------------------------------------
{
  const d = (line, character, code, message) => ({ range: { start: { line, character }, end: { line, character: character + 1 } }, code, message });
  const prog = 'Program P\nDevice = 18F27Q10\nClock = 8\nConfig FEXTOSC = OFF, _\n    RSTOSC = HFINTOSC_64MHZ\nDim countr As Byte\ncountr = 1\nSerialInit(9600)\n';
  // did you mean: one suggestion is preferred
  let fx = quickFixes('Dim counter As Byte\ncountr = 5\n', d(1, 0, 'E-UNDECLARED', '`countr` is not declared\nhelp: did you mean `counter`?'));
  assert.deepStrictEqual(fx.map((f) => [f.title, f.isPreferred]), [['Change to `counter`', true]]);
  assert.strictEqual(apply('Dim counter As Byte\ncountr = 5\n', fx[0].edits), 'Dim counter As Byte\ncounter = 5\n');
  fx = quickFixes('Dim w As Wrod\n', d(0, 9, 'E-UNDECLARED', '`Wrod` is not declared\nhelp: did you mean `PROD` or `Word`?'));
  assert.deepStrictEqual(fx.map((f) => [f.title, f.isPreferred]), [['Change to `PROD`', false], ['Change to `Word`', false]]);
  // the name is found on the line when the column is the statement's (Include, #option)
  fx = quickFixes('Include "intsoc"\n', d(0, 0, 'E-INCLUDE', 'module `intsoc` not found\nhelp: did you mean `intosc`?'));
  assert.strictEqual(apply('Include "intsoc"\n', fx[0].edits), 'Include "intosc"\n');
  fx = quickFixes('#option Strickt = true\n', d(0, 0, 'E-OPTION', 'unknown option `strickt`\nhelp: did you mean `Strict`?'));
  assert.strictEqual(apply('#option Strickt = true\n', fx[0].edits), '#option Strict = true\n');
  // Include goes after every header line (a continued Config included), not straight after Device
  fx = quickFixes(prog, d(7, 0, 'E-UNDECLARED', '`SerialInit` is not declared\nhelp: `SerialInit` is in the library module `serial`: add `Include "serial"` after `Device`'));
  assert.strictEqual(fx[0].title, 'Add `Include "serial"`');
  assert.strictEqual(apply(prog, fx[0].edits).split('\n')[5], 'Include "serial"');
  assert.strictEqual(quickFixes(prog.replace('Dim', 'Include "serial"\nDim'), d(8, 0, 'E-UNDECLARED', 'x\nhelp: add `Include "serial"` after `Device`')).length, 0, 'already included');
  // the message form, and a header inside #if ... #endif
  const pp = 'Module M\n#if X\nInclude "a"\n#endif\nDim y As Byte\n';
  assert.deepStrictEqual(includeAnchor(ws.analyze(pp)), { line: 3, first: 3 });
  fx = quickFixes(pp, d(4, 0, 'E-UNDECLARED', '`F` is not declared; it is declared in module `Lcd`, add `Include "lcd"` to this file (an Include is not inherited from another file)'));
  assert.strictEqual(apply(pp, fx[0].edits), 'Module M\n#if X\nInclude "a"\n#endif\nInclude "lcd"\nDim y As Byte\n');
  assert.strictEqual(apply('Program P', quickFixes('Program P', d(0, 0, 'E-UNDECLARED', 'help: add `Include "x"` after `Device`'))[0].edits), 'Program P\nInclude "x"');
  // closers
  const loop = 'For i = 1 To 3\n    i = 2\nEnd For\n';
  fx = quickFixes(loop, d(2, 0, 'E-SYNTAX', '`End For` is written `Next` here\nhelp: write `Next` here to close the `For`'));
  assert.deepStrictEqual(fx.map((f) => [f.title, f.isPreferred]), [['Replace `End For` with `Next`', true]]);
  assert.strictEqual(apply(loop, fx[0].edits), 'For i = 1 To 3\n    i = 2\nNext\n');
  const wrong = '    If a Then\n        b = 1\n    Next\n';
  fx = quickFixes(wrong, d(2, 4, 'E-SYNTAX', '`Next` has no `For` to close: the innermost open block is the `If` on line 1, closed by `End If`\nhelp: write `End If` here to close the `If`'));
  assert.deepStrictEqual(fx.map((f) => f.title), ['Replace `Next` with `End If`', 'Insert `End If` before this line']);
  assert.strictEqual(apply(wrong, fx[1].edits), '    If a Then\n        b = 1\n    End If\n    Next\n');
  // Clock in Hz, register bits, conditions, narrowing
  fx = quickFixes('Clock = 8000000\n', d(0, 8, 'E-CLOCK', 'Clock is in MHz\nhelp: write `Clock = 8` for 8000000 Hz'));
  assert.strictEqual(apply('Clock = 8000000\n', fx[0].edits), 'Clock = 8\n');
  fx = quickFixes('INTCONbits.GIE = 1\n', d(0, 0, 'E-UNDECLARED', 'x\nhelp: a register\'s bits are named on the register itself: write `INTCON.GIE`, not `INTCONbits.GIE`'));
  assert.strictEqual(apply('INTCONbits.GIE = 1\n', fx[0].edits), 'INTCON.GIE = 1\n');
  fx = quickFixes('If b Then\n', d(0, 3, 'E-COND', 'a condition must be Boolean, found Byte\nhelp: compare the number: `x <> 0` is true when it is not zero'));
  assert.strictEqual(apply('If b Then\n', fx[0].edits), 'If b <> 0 Then\n');
  fx = quickFixes('While a + b\n', d(0, 8, 'E-COND', 'x\nhelp: compare the number: `x <> 0` is true when it is not zero'));
  assert.strictEqual(apply('While a + b\n', fx[0].edits), 'While (a + b) <> 0\n');
  fx = quickFixes('If PORTB.0 Then\n', d(0, 3, 'E-COND', 'x\nhelp: compare the bit: `If PORTB.0 = 1 Then`'));
  assert.strictEqual(apply('If PORTB.0 Then\n', fx[0].edits), 'If PORTB.0 = 1 Then\n');
  fx = quickFixes('b = w + 1 : c = 2\n', d(0, 6, 'W-NARROW', 'assignment: Word may not fit in Byte; the value can be truncated'));
  assert.strictEqual(apply('b = w + 1 : c = 2\n', fx[0].edits), 'b = Byte(w + 1) : c = 2\n');
  assert.strictEqual(quickFixes('x = 1\n', d(0, 4, 'E-TYPE', 'no help here')).length, 0);
}

// --- folding -------------------------------------------------------------------------------------------------------
{
  const text = [
    'Include "a"', 'Include "b"', "' one", "' two", 'Sub A()', '    If x Then', '        y = 1', '    ElseIf z Then', '        y = 2', '    Else',
    '        y = 3', '    End If', '    Select y', '        Case 1', '            y = 0', '        Case Else', '            y = 1', '    End Select', 'End Sub',
    '(* block', '   comment *)', "' region pins", 'Dim p As Byte', "' endregion", '#if X', 'Dim q As Byte', '#else', 'Dim r As Byte', '#endif', 'Asm', '  nop', 'End Asm',
  ].join('\n');
  const got = foldingRanges(ws.analyze(text).lines).map((r) => `${r.startLine}-${r.endLine}${r.kind ? ':' + r.kind : ''}`);
  assert.deepStrictEqual(got, ['0-1:imports', '2-3:comment', '4-17', '5-6', '7-8', '9-10', '12-16', '13-14', '15-16', '19-20:comment', '21-23:region', '24-25', '26-27', '29-30']);
}

// --- a project in a temporary folder: program, own module, the repository's library and devices ----------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'basil-core-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const util = `Module Util
' Helpers.

' Adds two bytes, saturating at 255.
Public Function AddSat(ByVal a As Byte, ByVal b As Byte) As Byte
    Result = a + b
End Function

Public Const Limit = 200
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
Dim LED As PORTB.0
Dim total As Byte
Const Steps = 4

Sub Move(ByVal dx As Byte, ByVal dy As Byte)
    Dim i As Byte
    For i = 1 To Steps
        p.X = AddSat(p.X, dx)
        p.Y = Util.AddSat(p.Y, dy)
    Next
    If p.X > Limit Then
        High(LED)
    End If
End Sub

Sub Other(ByVal total As Byte)
    total = 1
End Sub

total = 0
Move(1, 2)
total = AddSat(total, 1)
DelayMs(100)
If total = 50 GoTo done
done:
End
`;
fs.writeFileSync(path.join(tmp, 'util.bas'), util);
fs.writeFileSync(path.join(tmp, 'main.bas'), main);
const settings = { compilerPath: 'basil', compilerArgs: ['-L', path.join(root, 'lib')], devicesPath: path.join(root, 'devices') };
const ctx = { file: path.join(tmp, 'main.bas'), text: main, folders: [tmp], settings, openText: () => undefined, fence: 'picbasic' };
const L = (n) => main.split('\n')[n];
const where = (r) => `${path.basename(r.file)}:${r.range.start.line}:${r.range.start.character}`;

// --- navigation, hover, completion, signature help -----------------------------------------------------------------
{
  assert.ok(F.hover(ctx, at(main, 18, 'AddSat')).contents.includes('Adds two bytes, saturating at 255.'));
  assert.ok(F.hover(ctx, at(main, 18, 'dx')).contents.includes('Parameter of `Move`'));
  assert.ok(F.hover(ctx, at(main, 18, 'X')).contents.includes('field of structure `TPoint`'));
  assert.ok(F.hover(ctx, at(main, 11, 'LED')).contents.includes('Alias for bit 0 of **PORTB**'));
  assert.ok(F.hover(ctx, at(main, 11, 'PORTB')).contents.includes('special function register'));
  assert.ok(F.hover(ctx, at(main, 3, 'util')).contents.includes('**Module Util**'));
  assert.ok(F.hover(ctx, at(main, 34, 'done')).contents.includes('*label, line 36*'));
  assert.ok(F.hover(ctx, at(main, 1, 'Device')).contents.includes('the target device'));
  assert.strictEqual(F.hover(ctx, { line: 33, character: 9 }).contents.split('\n')[0], '**100** = 100 = `0x64` = `0b01100100` (fits a Byte)');
  assert.deepStrictEqual(F.definition(ctx, at(main, 18, 'AddSat')).map(where), ['util.bas:4:16']);
  assert.deepStrictEqual(F.definition(ctx, at(main, 3, 'util')).map(where), ['util.bas:0:7']);
  assert.deepStrictEqual(F.definition(ctx, at(main, 34, 'done')).map(where), ['main.bas:35:0']);
  assert.deepStrictEqual(F.definition(ctx, at(main, 18, 'X', 1)).map(where), ['main.bas:6:4']);
  assert.deepStrictEqual(F.completion(ctx, { line: 18, character: L(18).indexOf('p.') + 2 }).map((i) => i.label), ['X', 'Y']);
  assert.deepStrictEqual(F.completion(ctx, { line: 19, character: L(19).indexOf('Util.') + 5 }).map((i) => i.label), ['AddSat', 'Limit']);
  assert.ok(F.completion(ctx, { line: 11, character: L(11).length }).some((i) => i.label === 'RB0'), 'register bits after PORTB.');
  assert.deepStrictEqual(F.completion({ ...ctx, text: main.replace('Dim total As Byte', 'Dim total As Word\ntotal.') }, { line: 13, character: 6 }).map((i) => i.label), ['Byte0', 'Byte1', 'Bytes', 'Words', 'Bits', 'Booleans', 'AsByte', 'AsShortInt', 'AsWord', 'AsInteger', 'AsLongWord', 'AsLongInt']);
  const inMove = F.completion(ctx, { line: 18, character: 8 });
  assert.ok(['dx', 'dy', 'i'].every((n) => inMove.some((i) => i.label === n)), 'parameters and locals of the routine');
  assert.ok(!F.completion(ctx, { line: 31, character: 0 }).some((i) => i.label === 'dx'), 'not outside it');
  const move = inMove.find((i) => i.label === 'Move');
  assert.strictEqual(move.insertText, 'Move(${1:dx}, ${2:dy})$0');
  const inc = F.completion({ ...ctx, text: main.replace('Include "util"', 'Include "se') }, { line: 3, character: 11 }).map((i) => i.label);
  assert.ok(inc.includes('util') && inc.includes('serial'), 'Include offers the modules beside the file and the library');
  assert.ok(F.completion({ ...ctx, text: main.replace('Device = 18F27Q10', 'Device = 18F') }, { line: 1, character: 12 }).some((i) => i.label === '18F27Q10'));
  assert.deepStrictEqual(F.completion(ctx, { line: 32, character: 2 }).filter((i) => i.label === 'Move').length, 1);
  assert.strictEqual(F.completion({ ...ctx, text: "x = 1 ' dim" }, { line: 0, character: 10 }).length, 0, 'no completion in a comment');
  const sig = F.signatureHelp(ctx, { line: 18, character: L(18).indexOf(', dx') + 2 });
  assert.deepStrictEqual([sig.label, sig.activeParameter, sig.parameters], ['AddSat(ByVal a As Byte, ByVal b As Byte) As Byte', 1, [[7, 22], [24, 39]]]);
  assert.strictEqual(F.signatureHelp(ctx, { line: 33, character: 8 }).label, 'DelayMs(n)');
  assert.strictEqual(F.signatureHelp({ ...ctx, text: 'x = F("a,b", ' }, { line: 0, character: 13 }), null, 'unknown routine');
}

// --- references, highlights, rename ---------------------------------------------------------------------------------
{
  assert.deepStrictEqual(F.references(ctx, at(main, 18, 'AddSat'), true).map(where), ['util.bas:4:16', 'main.bas:18:14', 'main.bas:19:19', 'main.bas:32:8']);
  assert.deepStrictEqual(F.references(ctx, at(main, 18, 'AddSat'), false).map(where), ['main.bas:18:14', 'main.bas:19:19', 'main.bas:32:8']);
  // the parameter `total` of Other hides the global in that routine
  assert.deepStrictEqual(F.references(ctx, at(main, 12, 'total'), true).map((r) => r.range.start.line), [12, 30, 32, 32, 34]);
  assert.deepStrictEqual(F.references(ctx, at(main, 27, 'total'), true).map((r) => r.range.start.line), [26, 27]);
  assert.deepStrictEqual(F.references(ctx, at(main, 18, 'X'), true).map((r) => `${r.range.start.line}:${r.range.start.character}`), ['6:4', '18:10', '18:23', '21:9']);
  assert.deepStrictEqual(F.references(ctx, at(main, 34, 'done'), true).map((r) => r.range.start.line), [34, 35]);
  assert.deepStrictEqual(F.highlights(ctx, at(main, 30, 'total')).map((h) => `${h.range.start.line}:${h.kind}`), ['12:write', '30:write', '32:write', '32:read', '34:read']);
  let r = F.rename(ctx, at(main, 13, 'Steps'), 'Count');
  assert.deepStrictEqual(Object.values(r.changes)[0].map((e) => e.range.start.line), [13, 17]);
  r = F.rename(ctx, at(main, 18, 'AddSat'), 'Plus');
  assert.deepStrictEqual(Object.keys(r.changes).map((f) => path.basename(f)).sort(), ['main.bas', 'util.bas']);
  assert.strictEqual(apply(util, r.changes[path.join(tmp, 'util.bas')]).includes('Public Function Plus('), true);
  assert.strictEqual(apply(main, r.changes[ctx.file]).includes('p.Y = Util.Plus(p.Y, dy)'), true);
  assert.match(F.rename(ctx, at(main, 13, 'Steps'), 'While').error, /reserved word/);
  assert.match(F.rename(ctx, at(main, 13, 'Steps'), 'total').error, /already declared/);
  assert.match(F.rename(ctx, at(main, 13, 'Steps'), 'LATB').error, /register or bit/);
  assert.match(F.rename(ctx, at(main, 13, 'Steps'), '9x').error, /not a name/);
  assert.match(F.prepareRename(ctx, at(main, 11, 'PORTB')).error, /name of the device/);
  assert.match(F.prepareRename(ctx, at(main, 33, 'DelayMs')).error, /reserved word/);
  assert.strictEqual(F.prepareRename(ctx, at(main, 11, 'LED')).placeholder, 'LED');
  // a routine of the library outside the workspace is not renamed from here
  const lib = { ...ctx, text: 'Program T\nDevice = 18F27Q10\nInclude "serial"\nSerialInit(9600)\n' };
  assert.match(F.prepareRename(lib, at(lib.text, 3, 'SerialInit')).error, /outside the workspace/);
}

// --- symbols and links ----------------------------------------------------------------------------------------------
{
  assert.deepStrictEqual(F.documentSymbols(ctx).map((s) => `${s.name}:${s.kind}${s.children.length ? '(' + s.children.map((c) => c.name).join(',') + ')' : ''}`), ['Main:module', 'TPoint:struct(X,Y)', 'p:variable', 'LED:variable', 'total:variable', 'Steps:constant', 'Move:method', 'Other:method']);
  assert.strictEqual(F.workspaceSymbols(ctx, 'adst').map((s) => `${s.name}@${path.basename(s.file)}`)[0], 'AddSat@util.bas');
  assert.deepStrictEqual(F.workspaceSymbols(ctx, 'sat').map((s) => s.name).slice(0, 1), ['AddSat'], 'a name holding the query before a fuzzy match');
  assert.strictEqual(F.workspaceSymbols(ctx, 'serialw')[0].name.toLowerCase().startsWith('serialw'), true);
  assert.deepStrictEqual(F.documentLinks(ctx).map((l) => path.basename(l.file)), ['util.bas']);
}

// --- semantic tokens -------------------------------------------------------------------------------------------------
{
  const toks = S.semanticTokens(ctx).map((t) => `${L(t.line).slice(t.character, t.character + t.length)}:${t.type}${t.modifiers.length ? '.' + t.modifiers.join('.') : ''}`);
  for (const want of ['Main:namespace.declaration', 'TPoint:struct.declaration', 'X:property.declaration', 'LED:variable.declaration', 'PORTB:variable.defaultLibrary', 'Steps:variable.declaration.readonly', 'dx:parameter.declaration', 'dx:parameter', 'i:variable.declaration', 'AddSat:function', 'Util:namespace', 'Limit:variable.readonly', 'done:label.declaration', 'done:label']) {
    assert.ok(toks.includes(want), `semantic token ${want}: ${toks.join(' ')}`);
  }
  assert.ok(!toks.some((t) => /^(Dim|As|Byte|If|Then|High|DelayMs):/.test(t)), 'keywords are left to the grammar');
  const libctx = { ...ctx, text: 'Program T\nDevice = 18F27Q10\nInclude "serial"\nSerialInit(9600)\n' };
  assert.ok(S.semanticTokens(libctx).some((t) => t.type === 'function' && t.modifiers.includes('defaultLibrary')), 'library routines are defaultLibrary');
  assert.deepStrictEqual(S.encode([{ line: 1, character: 4, length: 3, type: 'variable', modifiers: ['readonly'] }, { line: 1, character: 9, length: 2, type: 'function', modifiers: [] }]), [1, 4, 3, 4, 2, 0, 5, 2, 6, 0]);
}

// --- inlay hints and the listing -------------------------------------------------------------------------------------
{
  assert.ok(isLiteral([{ t: 'number', text: '1' }]) && isLiteral([{ t: 'punct', text: '-' }, { t: 'number', text: '1' }]) && !isLiteral([{ t: 'word', text: 'x' }]));
  const params = (mode) => inlayHints(ctx, null, { parameterNames: mode, codeSize: false }).map((h) => `${h.position.line}:${h.label}`);
  assert.deepStrictEqual(params('literals'), ['31:dx:', '31:dy:', '32:b:']);
  assert.deepStrictEqual(params('all'), ['18:a:', '18:b:', '19:a:', '19:b:', '31:dx:', '31:dy:', '32:a:', '32:b:']);
  assert.deepStrictEqual(params('off'), []);

  const lst = [
    '; PIC18F27Q10   9 words (18 bytes)', ';', '0000  __reset:', '0000      clrf    x, c',
    '', '      ; main.bas:31  total = 0', '0002      clrf    total, c',
    '', '      ; main.bas:33  total = AddSat(total, 1)', '0004      movff   total, a', '0008      call    AddSat', '000C      movwf   total, c',
    '', '; ---- helper __mul', '000E      nop',
    '', '      ; main.bas:31  total = 0', '0010      nop',
  ].join('\n');
  const parsed = parseListing(lst);
  assert.deepStrictEqual([parsed.device, parsed.words, parsed.unit], ['PIC18F27Q10', 9, 2]);
  assert.deepStrictEqual([...parsed.files.get('main.bas')], [[31, 2], [33, 5]], 'two-word instructions count twice; helpers and start-up are nobody\'s');
  const p16 = parseListing('; PIC16F17146   3 words\n0000  __reset:\n\n      ; m.bas:2  x = 1\n0000      movlw   0x01\n0001      movwf   x\n0002      goto    $');
  assert.deepStrictEqual([p16.unit, [...p16.files.get('m.bas')]], [1, [[2, 3]]]);
  assert.strictEqual(parseListing('; basil output for DSPIC33CK64MC105\n  mov w0, w1'), null);

  fs.mkdirSync(path.join(tmp, 'output'));
  const fresh = new Date(Date.now() + 5000);
  fs.writeFileSync(path.join(tmp, 'output', 'main.lst'), lst);
  fs.utimesSync(path.join(tmp, 'output', 'main.lst'), fresh, fresh);
  const sizes = inlayHints(ctx, null, { parameterNames: 'off', codeSize: true }).map((h) => `${h.position.line}:${h.label}`);
  assert.deepStrictEqual(sizes, ['30:2 words', '32:5 words']);
  assert.deepStrictEqual(inlayHints({ ...ctx, text: main + ' ' }, null, { parameterNames: 'off', codeSize: true }), [], 'unsaved changes hide the sizes');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(tmp, 'output', 'main.lst'), old, old);
  assert.deepStrictEqual(inlayHints(ctx, null, { parameterNames: 'off', codeSize: true }), [], 'a listing older than the source is ignored');
}

// --- formatting ------------------------------------------------------------------------------------------------------
{
  const src = 'sub a()\nif x then\ny = 1   \nend if\nend sub\n';
  assert.strictEqual(apply(src, formatEdits(src, { insertSpaces: true, tabSize: 4 })), 'Sub a()\n    If x Then\n        y = 1\n    End If\nEnd Sub\n');
  // Enter after `if x then`: the finished line is corrected and the new one indented
  const typed = 'Sub a()\n    if x then\n';
  assert.strictEqual(apply(typed, onTypeEdits(typed, { line: 2, character: 0 }, '\n', { insertSpaces: true, tabSize: 4, caseCorrect: true })), 'Sub a()\n    If x Then\n        ');
  // Enter before an existing `End If` gives it the If's level
  const before = 'If x Then\n    y = 1\n        End If\n';
  assert.strictEqual(apply(before, onTypeEdits(before, { line: 2, character: 8 }, '\n', { insertSpaces: true, tabSize: 4 })), 'If x Then\n    y = 1\nEnd If\n');
  // a separator corrects the words before the cursor, never the one it is in
  const sp = 'dim x as byt';
  assert.strictEqual(apply(sp, onTypeEdits(sp, { line: 0, character: 4 }, ' ', { caseCorrect: true })), 'Dim x As byt');
  assert.deepStrictEqual(onTypeEdits('dim', { line: 0, character: 2 }, ' ', { caseCorrect: true }), []);
}

// --- compiler output and the diagnostics store ------------------------------------------------------------------------
{
  assert.deepStrictEqual([tokenWidth('countr = 5', 0), tokenWidth('x = "abc" + y', 4), tokenWidth('If i = 3', 8), tokenWidth('PORTB.0 = 1', 0), tokenWidth('x = 1.5', 4)], [6, 5, 0, 5, 3]);
  const out = [
    '.p.picbasic-tmp.bas:6:1: error[E-UNDECLARED]: `countr` is not declared',
    '    countr = 5', '    ^^^^^^', '  = help: did you mean `counter`?',
    '.p.picbasic-tmp.bas:4:5: note: `counter` is declared here', '    Dim counter As Byte', '        ^^^^^^^',
    './util.bas:11:18: warning[W-NARROW]: assignment: Word may not fit in Byte', '  = note: an aside',
    'basil: 1 error(s), 1 warning(s)',
  ].join('\n');
  const ds = parseOutput(out, { cwd: '/w', checked: '.p.picbasic-tmp.bas', real: '/w/p.bas', lineText: (f, ln) => (f === '/w/p.bas' && ln === 5 ? 'countr = 5' : '') });
  assert.deepStrictEqual(ds.map((x) => [x.file, x.code, x.severity, x.range.start.line, x.range.start.character, x.range.end.character]), [['/w/p.bas', 'E-UNDECLARED', 'error', 5, 0, 6], ['/w/util.bas', 'W-NARROW', 'warning', 10, 17, 18]]);
  assert.strictEqual(ds[0].message, '`countr` is not declared\nhelp: did you mean `counter`?');
  assert.deepStrictEqual(ds[0].notes, [{ file: '/w/p.bas', line: 3, character: 4, message: '`counter` is declared here' }]);
  assert.deepStrictEqual([ds[1].remarks, ds[1].help], [['an aside'], []]);

  const published = [];
  const store = new DiagnosticStore((f, list) => published.push(`${f}:${list.map((x) => x.code).join(',')}`));
  const mk = (code) => ({ code, message: code, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } });
  store.set('/a.bas', new Map([['/a.bas', [mk('E-A')]], ['/m.bas', [mk('E-M')]]]));
  store.set('/b.bas', new Map([['/b.bas', []], ['/m.bas', [mk('E-M'), mk('E-N')]]]));
  store.set('/a.bas', new Map([['/a.bas', []]]));
  assert.deepStrictEqual(published, ['/a.bas:E-A', '/m.bas:E-M', '/b.bas:', '/m.bas:E-M,E-N', '/a.bas:', '/m.bas:E-M,E-N'], 'a module keeps what another program found');
  store.clear('/b.bas');
  assert.deepStrictEqual(published.slice(-1), ['/m.bas:'], 'clearing republishes only the files that had problems');

  // a module is checked through a program beside it that includes it
  assert.strictEqual(includingProgram({ ...ctx, file: path.join(tmp, 'util.bas'), text: util }, []), path.join(tmp, 'main.bas'));
  assert.strictEqual(includingProgram({ ...ctx, file: path.join(tmp, 'nothing.bas'), text: 'Module Nothing\n' }, []), null);
}

// --- review findings ---------------------------------------------------------------------------------------------
{
  // Array parameters (`Name()`) and default values take part in signature help, snippets, hover and scope.
  const arr = 'Program A\nDevice = 18F27Q10\nDim buf(8) As Byte\nSub Fill(ByRef buf() As Byte, ByVal n As Byte = 5)\n    buf(0) = n\nEnd Sub\nFill(buf, 1)\nbuf(1) = 2\n';
  const actx = { ...ctx, file: path.join(tmp, 'arr.bas'), text: arr };
  const sig = F.signatureHelp(actx, { line: 6, character: 5 });
  assert.deepStrictEqual([sig.label, sig.activeParameter], ['Fill(ByRef buf() As Byte, ByVal n As Byte = 5)', 0]);
  const fill = F.completion(actx, { line: 7, character: 0 }).find((i) => i.label === 'Fill');
  assert.strictEqual(fill.insertText, 'Fill(${1:buf}, ${2:n})$0');
  assert.ok(F.hover(actx, { line: 4, character: 5 }).contents.includes('ByRef buf() As Byte'), 'the parameter, not the global');
  assert.deepStrictEqual(F.references(actx, { line: 2, character: 5 }, true).map((r) => r.range.start.line), [2, 6, 7], 'the parameter hides the global in Fill');

  // Rename refuses a name that already means something where the old one is used.
  const cnt = 'Program C\nDevice = 18F27Q10\nInclude "util"\nDim count As Byte\nDim t As Byte\nSub AddTo(ByVal steps As Byte)\n    count = count + steps\nEnd Sub\nt = AddSat(t, 1)\n';
  const cctx = { ...ctx, file: path.join(tmp, 'cnt.bas'), text: cnt };
  assert.match(F.rename(cctx, { line: 3, character: 5 }, 'steps').error, /parameter of `AddTo`/);
  assert.match(F.rename(cctx, { line: 4, character: 4 }, 'AddSat').error, /AddSat` of module Util/);
  assert.ok(F.rename(cctx, { line: 3, character: 5 }, 'total').changes, 'a free name is fine');

  // Rename and references from a program outside the workspace folders also change that program.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'basil-out-'));
  process.on('exit', () => fs.rmSync(outside, { recursive: true, force: true }));
  const op = 'Program O\nDevice = 18F27Q10\nInclude "util"\nDim x As Byte\nx = AddSat(x, 1)\n';
  fs.writeFileSync(path.join(outside, 'o.bas'), op);
  const octx = { ...ctx, file: path.join(outside, 'o.bas'), text: op, settings: { ...settings, compilerArgs: ['-L', tmp, ...settings.compilerArgs] } };
  const ren = F.rename(octx, { line: 4, character: 5 }, 'Plus');
  assert.deepStrictEqual(Object.keys(ren.changes).map((f) => path.basename(f)).sort(), ['main.bas', 'o.bas', 'util.bas']);

  // An unsaved document: its own places come back with file '', and highlights never read another file's lines.
  const untitled = { ...ctx, file: '', text: 'Program U\nDevice = 18F27Q10\nInclude "serial"\nDim total As Byte\ntotal = 1\nSerialInit(9600)\n' };
  assert.deepStrictEqual(F.definition(untitled, { line: 4, character: 1 }).map((l) => l.file), ['']);
  assert.deepStrictEqual(F.highlights(untitled, { line: 5, character: 2 }).map((h) => h.range.start.line), [5]);
  assert.deepStrictEqual(Object.keys(F.rename(untitled, { line: 4, character: 1 }, 'sum').changes), ['']);

  // The `static` modifier of a Static local.
  const st = { ...ctx, text: 'Sub F()\n    Static Dim n As Byte\n    n = n + 1\nEnd Sub\n' };
  assert.ok(S.semanticTokens(st).some((t) => t.line === 2 && t.modifiers.includes('static')));

  // Format Selection of whole lines leaves the line it ends on alone.
  const sel = 'Dim a As Byte\nDim b As Byte\ndim c as byte   \n';
  assert.deepStrictEqual(require('../src/format').rangeFormatEdits(sel, { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } }, { indent: true }), []);

  // A document's own check drops what other checks said about it earlier.
  const pub = [];
  const store = new DiagnosticStore((f, list) => pub.push(`${f}:${list.map((x) => x.code).join(',')}`));
  const mk = (code) => ({ code, message: code, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } });
  store.set('/a.bas', new Map([['/a.bas', []], ['/m.bas', [mk('E-OLD')]]]));
  store.set('/b.bas', new Map([['/b.bas', []], ['/m.bas', [mk('E-OLD')]]]));
  store.set('/m.bas', new Map([['/m.bas', []]]));
  assert.strictEqual(pub[pub.length - 1], '/m.bas:', 'the module, fixed and checked, is clear although two programs said otherwise');
  store.clear('/m.bas');
  assert.strictEqual(pub[pub.length - 1], '/m.bas:', 'and stays clear when closed');

  // Workspace symbols: every name that starts with the query comes before fuzzy matches.
  const all = F.workspaceSymbols({ file: '', text: '', folders: [root], settings: {}, openText: () => undefined }, 'e');
  const starts = all.findIndex((x) => !x.name.toLowerCase().startsWith('e'));
  assert.ok(starts === -1 || all.slice(starts).every((x) => !x.name.toLowerCase().startsWith('e')), 'prefix matches first');
}

console.log('core ok');
