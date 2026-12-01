# PIC BASIC for VS Code

Editor support for the `basil` PIC BASIC compiler (`.bas` files).

* **Device name correction** — with a `Device = 18F27Q10` line, register and bit names take the spelling
  of the device description (`lata = 0` becomes `LATA = 0`, `portb.0` becomes `PORTB.0`) at the same moments as
  keywords. A name the program declares itself is left alone. The description is found in the nearest
  `devices` folder above the file, the workspace, or `picbasic.devicesPath`.
* **Keyword case correction** — `dim x as byte` becomes `Dim x As Byte` as you type a separator
  (space, `(`, `,`, `:`, Enter), on save, and on *Format Document*. Strings, comments, `Asm` blocks,
  preprocessor lines, `Config` settings, `$hex`/`%bin` literals, identifiers and `.member` names are never touched.
  The table is checked against `src/lexer.rs` by `npm test`.
* **Formatting** — re-indents `Sub`/`Function`/`If`/`Select`/loops (4 spaces or your tab setting), trims trailing whitespace.
  On Enter the line just finished is corrected and re-levelled and the new line indented for its block
  (`editor.formatOnType` is on for `.bas` files); typing a closing word (`End If`, `Next`, `Wend`) outdents it at once.
* **Highlighting**, snippets, bracket/comment configuration (`'`, `//`, `(* *)`, `{ }`).
* **Semantic highlighting** — names coloured by what they are, which the grammar alone cannot tell: registers and
  bits of the device, constants, parameters, routines, structures, modules and labels, and library routines apart
  from your own (`variable.defaultLibrary`, `variable.readonly`, `parameter`, ... for themes).
* **Diagnostics** — runs `basil --check` on open/save (or while typing with `picbasic.diagnostics = onType`). The
  `help:` and note lines of a message are kept, and the code (`E-UNDECLARED`) links to `basil --explain`. A library
  `Module` has no `Device`, so it is checked through a program that includes it (an open one, one beside it, or one
  above a `lib` folder) when it is opened and saved; only the module's own problems are shown on it. Two programs that include one module each
  keep their findings in it, and a closed file's problems are withdrawn.
* **Quick fixes** (Ctrl+.) — made from the compiler's own suggestions: *Change to* a "did you mean" name (variables,
  routines, registers, bits, `Config` settings and values, `#option`, `Include` modules, labels); *Add
  `Include "serial"`* for a library routine (after the last header line, so `Clock` and `Config` stay first); replace
  a wrong closing word (`End For` becomes `Next`) or insert the missing one; `Clock = 8000000` becomes `Clock = 8`;
  `INTCONbits.GIE` becomes `INTCON.GIE`; a non-Boolean condition gets `<> 0` (`= 1` for a bit); a narrowing assignment
  gets an explicit conversion (`b = Byte(w + 1)`); and *Explain E-…* for every code.
* **Navigation** — outline (structure fields as children), go to definition (own file, parameters, locals, labels,
  structure fields, `Include`d modules, `Module.Member`, `lib/`, the `Include "name"` itself), find all references and
  highlights (a parameter or local in its routine, a global outside the routines that hide it, a public declaration of
  a module in every workspace file that includes it, also as `Module.Name`), workspace symbols (Ctrl+T), `Include`
  links, folding of blocks, `If`/`Else` branches, `Case`s, comments, `#if` blocks, `Include` runs and `' region`s.
* **Rename** (F2) — the same scope rules as references, across the files of the workspace. A reserved word, a
  register, a name that would clash and a declaration outside the workspace (or in basil's built-in library) are refused.
* **Hover and completion everywhere** — hover shows documentation for: reserved words; your own and library routines (parameters, return type, doc comment, where defined); `Module.Member` and `Include "name"` (what the library does and its public routines); parameters, locals, labels and structure fields; registers and bits of the program's `Device` (address, width, bit fields, mask, datasheet) including what a `Dim x As PORTB.0` alias points at; `Config` fields and their allowed values; and numeric literals (decimal, hex, binary). Completion offers the same, plus registers, bits and `Module.` members after a dot, a structure's fields after `variable.`, `Byte0`/`Word1`/... after a number variable, the modules after `Include "`, the parts after `Device =`, `Config` fields and values, types first after `As`, and the current routine's parameters and locals (not other routines'). A routine is completed as a call with its parameters to fill in.
* **Signature help** — for your routines, library routines (also `Module.Name(`) and the built-ins (`DelayMs(n)`, `High(pin)`, ...).
* **Inlay hints** — parameter names before literal arguments (`AddSat(b: 1)`, `picbasic.inlayHints.parameterNames`),
  and after a debug build the **program words each line became** at its end, with a routine's total on its first
  line (`picbasic.inlayHints.codeSize`). The sizes come from the listing (`output/<name>.lst`) and show only while
  the file is saved and not newer than the listing; a new listing updates them.
* **Status bar** — the target device and `Clock` of the active program, and the words of its last build; click to
  pick another device.
* **Build** — *PIC BASIC: Build / Check / Show Resource Report* commands and a `picbasic` task type with the `$basil` problem matcher.

All of this except the VS Code commands is shared with the Zed extension's language server (`zed-extension/lsp`),
so the two editors behave the same.

## Project, programming and debugging

Requirements: the Microchip *MPLAB Extension Pack* and the device pack of the target (basil needs it anyway);
a programmer/debugger only for physical hardware (the simulator needs none).

### Quick start

New Project, pick the device and 4000000 Hz, *Select Programmer/Debugger* (Simulator), **Ctrl+F7**, then **F5**.
Hardware: select the tool, **Ctrl+F7** and F5 to debug it, or **F8** to program it.

### Commands

Open the Command Palette (Ctrl+Shift+P) and type *PIC BASIC*. The editor title bar also has buttons for
Build, Build Debug, Program and Select Programmer/Debugger on `.bas` files.

| Command | Key | What it does |
|---|---|---|
| New Project | | Pick a folder, name, device (from the `devices/` descriptions) and oscillator frequency. Creates the `.bas`, `picbasic.json` (project settings), `.vscode/launch.json`, `.vscode/tasks.json`, `dist/` and a `.gitignore`. |
| Pick Target Device | | Changes the `Device` line, `picbasic.json` and `launch.json` together. |
| Select Programmer/Debugger | | Simulator, or a PICkit / ICD / Snap the MPLAB extension reports as connected (a fixed list if none is). Stored in `picbasic.json` and `launch.json`. |
| Build (F7) | F7 | `basil`, then copies `.hex`, `.elf` and `.map` into `dist/`. |
| Build Debug (Ctrl+F7) | Ctrl+F7 | `basil -g`, then the same copy. |
| Debug in Simulator (basil-sim) | | `basil -g -O0 --keep-vars`, copies to `dist/`, then debugs in picsim's `basil-sim-dap` (needs the *Basil PIC Simulator Debugger* extension). Passes `<program>.stim.toml` as the board when it exists. |
| Program Device (F8) | F8 | Builds, then programs `dist/<name>.hex` through the MPLAB extension with the selected tool. Refuses the simulator. |
| Show Build Output | | Opens the output channel. |
| Show Listing for Current Line | | Opens the program's listing (`output/<name>.lst`) beside the source at the instructions of the line the cursor is on (a debug build marks them). |
| Explain Diagnostic Code | | `basil --explain` for the code under the cursor (or one you type): what it means, and for the common ones a program that raises it and the fix. Also a quick fix on every diagnostic, and the code in the Problems view is a link to it. |
| Check Toolchain (basil --doctor) | | Shows the tools and device packs basil finds and runs a test build, in the output channel. |

F7, Ctrl+F7 and F8 apply while a `.bas` file is active. A second build is refused while one is running.

### Debugging in the Basil simulator

*Debug in Simulator (basil-sim)* builds at `-O0` and starts a session on picsim's `basil-sim-dap`: breakpoints on `.bas` lines,
stepping, call stack and variables by name and type, all simulated. Install the *Basil PIC Simulator Debugger* VSIX
(`picsim/scripts/package-vscode.py`) and set `basilSim.adapterPath`. A hand-written entry looks like

```json
{ "type": "basil-sim", "request": "launch", "name": "Debug in simulator",
  "program": "${workspaceFolder}/dist/main.hex", "device": "18F27Q10", "stopOnEntry": true }
```

Add `"stimulus": "<file>.stim.toml"` to drive pins, serial receive and the ADC. See *Debugging in the editor with
`basil-sim-dap`* in `docs/MANUAL.md`.

### Debugging

1. *Select Programmer/Debugger* (the simulator is the default).
2. **Build Debug (Ctrl+F7)**. This runs `basil -g`, which puts BASIC line numbers, variables and routines
   into `dist/<name>.elf`.
3. **F5** starts the `PIC BASIC: Debug` configuration of `.vscode/launch.json` (`mplab-core-da`, stop on entry).
   F9 sets a breakpoint, F10 steps over, F11 steps into, Shift+F11 steps out, Shift+F5 stops.

Breakpoints and stepping work on the `.bas` lines (library modules included). The debugger sees global variables
and each routine's parameters and locals with their BASIC types (Byte, Word, Integer, String, arrays; structures
as bytes). Interrupt handlers and routines that were not inlined appear as functions; the locals of an inlined routine
are not listed. Code the compiler adds (start-up, helpers) is shown under the nearest statement.
This was checked with the MPLAB X simulator's command-line debugger (call stack with parameters, `print` of
globals and parameters); the VS Code Locals and Watch views use the same ELF but have not been exercised.
Edit `launch.json` to change the tool, `stopOnEntry` or the `dap.log` path. When reporting a problem include the
VS Code, basil, MPLAB Extension Pack and device pack versions, the device, the tool, a minimal project, the
build output and `dap.log`.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The debugger cannot find `dist/<name>.elf` | Run **Build Debug (Ctrl+F7)** first; F7 and the plain Build also write an ELF, but only Ctrl+F7 has the BASIC line and variable information. |
| A breakpoint does not stop | The ELF is older than the source, or was built without `-g`. Rebuild with Ctrl+F7. |
| Stepping shows assembly or a library file | Normal: compiler-added code is shown under the nearest statement, and library routines (`serial.bas`, `intosc.bas`) are real source files you step into. |
| A variable is missing or shows another routine's value | Routines share RAM. Only variables of the routine you are stopped in are valid; an inlined routine's locals are not listed. |
| Locals/Watch empty | Not yet exercised in VS Code. The simulator's `print NAME` and the call-stack parameters work on the same ELF; send `dap.log`. |
| "cannot run basil" / no `.hex` | Set `picbasic.compilerPath`; `pic-as` (MPLAB XC8) and the device pack must be installed. |
| Programming does nothing | The simulator cannot program a chip. Select a PICkit/ICD/Snap, check cabling and target power. |
| Device list empty | Set `picbasic.devicesPath` to the folder holding the device `.toml` files. |

### Project settings (`picbasic.json`)

```json
{ "name": "Blink", "device": "18F27Q10", "clockHz": 4000000, "source": "Blink.bas",
  "debug": { "tool": "Simulator" }, "programming": { "tool": "PICkit 4" } }
```

`debug.serial` / `programming.serial` name a specific connected tool. `source` tells the commands which file to build
when no `.bas` file is open.

## Settings

| Setting | Default |
|---|---|
| `picbasic.compilerPath` | `basil` |
| `picbasic.compilerArgs` | `[]` (e.g. `["-L","/path/lib","--pic-as","/path/pic-as"]`) |
| `picbasic.autoCorrectKeywords` | `true` |
| `picbasic.fixKeywordCaseOnSave` | `true` |
| `picbasic.autoCorrectDeviceNames` | `true` |
| `picbasic.devicesPath` | empty (search as above) |
| `picbasic.formatIndentation` | `true` |
| `picbasic.diagnostics` | `onSave` (`off`, `onSave`, `onType`) |
| `picbasic.checkModules` | `true`: a library module is checked through a program that includes it |
| `picbasic.inlayHints.parameterNames` | `literals` (`off`, `literals`, `all`) |
| `picbasic.inlayHints.codeSize` | `true`: program words per line after a debug build |

Set `"[picbasic]": { "editor.formatOnSave": true }` to format on save, `"[picbasic]": { "editor.formatOnType": false }`
to leave Enter to VS Code's own indentation, and `"editor.inlayHints.enabled": "offUnlessPressed"` to show hints only while
Ctrl+Alt is held.

## Install

    cd vscode-extension && npm test && npx @vscode/vsce package
    code --install-extension picbasic-0.3.0.vsix

`npm test` runs the shared modules' tests and drives the language server (`test/lsp.js`, which runs basil when it is
on the PATH). `node test/vscode/run.js` runs the extension inside VS Code on a virtual display (`xvfb-run`), with a
throw-away profile, through VS Code's own provider commands.
