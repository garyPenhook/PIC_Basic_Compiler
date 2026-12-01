'use strict';
// Runs test/vscode/suite.js inside a real VS Code with this extension loaded, in a throw-away profile (its own user
// data and extensions folders), on a virtual display (xvfb-run). Not part of `npm test`, which needs no VS Code:
//   node test/vscode/run.js [path to the VS Code executable]
// Default executable: $VSCODE_EXECUTABLE, else /usr/share/code/code (Linux). Needs basil on PATH for the diagnostics.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ext = path.join(__dirname, '../..');
const root = path.join(ext, '..');
const exe = process.argv[2] || process.env.VSCODE_EXECUTABLE || '/usr/share/code/code';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'picbasic-vscode-'));
const work = path.join(tmp, 'work');
fs.mkdirSync(path.join(work, '.vscode'), { recursive: true });
fs.writeFileSync(path.join(work, '.vscode', 'settings.json'), JSON.stringify({
  'picbasic.compilerArgs': ['-L', path.join(root, 'lib')],
  'picbasic.devicesPath': path.join(root, 'devices'),
  'security.workspace.trust.enabled': false,
}, null, 2));
fs.writeFileSync(path.join(work, 'util.bas'), `Module Util
' Adds two bytes.
Public Function AddSat(ByVal a As Byte, ByVal b As Byte) As Byte
    Result = a + b
End Function
`);
fs.writeFileSync(path.join(work, 'main.bas'), `Program Main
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
`);
fs.writeFileSync(path.join(work, 'fmt.bas'), 'sub a()\nif x then\n\nend if\nend sub\n');
fs.writeFileSync(path.join(work, 'enter.bas'), 'Sub a()\nif x then\nEnd Sub\n');
fs.writeFileSync(path.join(work, 'bad.bas'), 'Program Bad\nDevice = 18F27Q10\nDim counter As Byte\ncountr = 5\n');

const args = [
  work, '--no-sandbox', '--disable-gpu', '--disable-updates', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  `--user-data-dir=${path.join(tmp, 'user')}`, `--extensions-dir=${path.join(tmp, 'extensions')}`,
  `--extensionDevelopmentPath=${ext}`, `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
];
// Always on a virtual display, so no window appears on the desktop; BASIL_VSCODE_SHOW=1 shows it instead.
const show = process.env.BASIL_VSCODE_SHOW === '1';
const [cmd, argv] = show ? [exe, args] : ['xvfb-run', ['-a', exe, ...args]];
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (!show) {
  delete env.WAYLAND_DISPLAY;
  env.XDG_SESSION_TYPE = 'x11';
}
const child = cp.spawn(cmd, argv, { stdio: 'inherit', env });
const timer = setTimeout(() => {
  console.error('vscode test: timed out');
  child.kill('SIGKILL');
}, 180000);
child.on('exit', (code) => {
  clearTimeout(timer);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code === null ? 1 : code);
});
