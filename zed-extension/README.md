# Basil for Zed

Language support for the basil compiler. The language server shares its code with the VS Code extension
(`vscode-extension/src`), so hover, completion, navigation, quick fixes and formatting are the same in both editors.

| Piece | What it gives |
|---|---|
| `grammar/` | token-level tree-sitter grammar (case-insensitive keywords via `src/scanner.c`); never an error, so Asm blocks and half-typed lines highlight too |
| `languages/basil/` | highlighting, outline, comments, auto-closed brackets and quotes (not inside strings and comments), auto-indent after a block opener and on a closing word, a run button on the `Program` line, colours for the language server's semantic tokens |
| `lsp/basil-lsp.js` | the language server (Node, no dependencies), below |
| `snippets/basil.json` | program shapes: `program`, `programfull`, `sub`, `func`, `isr`, `selectr`, `forstep`, `dowhile`, `#if`, ... |
| `src/lib.rs` | starts `basil-lsp`, passes the `lsp.basil-lsp` settings to it |
| `config/` | tasks (`basil: build`, `check`, `debug build`, `dual build`, `report`, `build + open listing`, `build + open assembly`, `explain selected code`, `doctor`, `clean`), the project settings template |

## The language server

* **Diagnostics** from `basil --check` while you type (or on save), with the compiler's `help:` lines and notes.
  Hovering a problem shows `basil --explain` for its code. A library `Module` is checked through a program that
  includes it, when it is opened and saved (basil reads the saved file).
* **Quick fixes** (`editor: toggle code actions`, Ctrl+.) from the compiler's suggestions: a "did you mean" name, a
  missing `Include "module"` (placed after the header lines), a wrong closing word, `Clock` in Hz, `INTCONbits.GIE`,
  a non-Boolean condition, a narrowing assignment.
* **Hover** for reserved words, your own and library routines, parameters, locals, structure fields, labels,
  `Include "name"`, registers and bits of the `Device`, `Config` fields and values, and numbers in every radix.
* **Completion** of names in scope, registers and bits, `Module.` members, a structure's fields after `variable.`,
  `Byte0`/`Word1`/... after a number variable, the modules after `Include "`, the parts after `Device =`, `Config`
  fields and values; a routine is completed as a call with its parameters to fill in.
* **Signature help** for your routines, library routines and the built-ins (`DelayMs(n)`).
* **Go to definition**, **find all references**, **document highlights**, **rename** (across the workspace's files;
  refused for reserved words, registers, clashes and the built-in library), **outline** and **project symbols**.
* **Inlay hints**: parameter names before literal arguments, and after a debug build (`basil: debug build (-g)`)
  the program words each line became, with a routine's total on its first line. Zed shows inlay hints once
  `"inlay_hints": { "enabled": true }` is in the settings (or with `editor: toggle inlay hints`).
* **Semantic tokens**: registers, constants, parameters, library routines and labels in their own colours, with
  `"semantic_tokens": "combined"` for the language (the project template sets it).
* **Formatting** (`editor: format`): keyword and register-name case, block indentation, trailing whitespace. As you
  type, a keyword is corrected after the next space or bracket (`dim` becomes `Dim`), and Enter re-indents the line
  just finished and the new one (Zed's `use_on_type_format`, on by default).

## Install

```
cargo install tree-sitter-cli        # once
zed-extension/scripts/zed-install.sh
```

Then in Zed: command palette -> `zed: install dev extension` -> choose `zed-extension/` (after an update:
`zed: rebuild dev extension`, or restart the language server with `editor: restart language server`).

The script generates the parser, publishes `grammar/` as a local git repository and pins `extension.toml` to it, links
`basil-lsp` into `~/.local/bin` and merges the tasks into `~/.config/zed/tasks.json`. The snippets come with the
extension; the script removes the copy older versions put in `~/.config/zed/snippets/basil.json` if it is unchanged.

## Settings

Copy `config/project-settings.json` to a project's `.zed/settings.json`. It pins `.bas` to Basil (another extension
claims the same suffix), turns on semantic tokens and keeps asm-lsp off the generated `.S`. The server reads these
`initialization_options` (also accepted as `settings`, which apply without a restart):

| Option | Default | |
|---|---|---|
| `compilerPath` | `basil` | the compiler |
| `compilerArgs` | `[]` | extra arguments for every check (`["-L", "/path/lib"]`; `-L` and `--devices` folders are also searched for hover and completion) |
| `diagnostics` | `onChange` | `onChange`, `onSave` or `off` |
| `devicesPath` | | folder of the device descriptions, if not found beside the program, above it or with the compiler |
| `autoCorrectKeywords` | `true` | correct keyword case as you type |
| `autoCorrectDeviceNames` | `true` | also register and bit names (`lata` becomes `LATA`) |
| `formatIndentation` | `true` | formatting and Enter re-indent |
| `checkModules` | `true` | check a library module through a program that includes it |
| `explainInHover` | `true` | `basil --explain` in the hover of a problem |
| `inlayHints` | `{ "parameterNames": "literals", "codeSize": true }` | `parameterNames`: `literals`, `all` or `off` |

`"lsp": { "basil-lsp": { "binary": { "path": "/path/to/basil-lsp" } } }` runs another copy of the server.

## Keys

The script does not install key bindings. To get the VS Code extension's keys, add to `~/.config/zed/keymap.json`:

```json
{
  "context": "Editor && extension == bas",
  "bindings": {
    "f7":       ["task::Spawn", { "task_name": "basil: build" }],
    "ctrl-f7":  ["task::Spawn", { "task_name": "basil: debug build (-g)" }],
    "f6":       ["task::Spawn", { "task_name": "basil: check (front end only)" }],
    "shift-f7": ["task::Spawn", { "task_name": "basil: resource report" }]
  }
}
```

## Tests

`cd vscode-extension && npm test` includes `test/lsp.js`, which drives this server over stdio as an editor does.
The query files are checked against the grammar with `tree-sitter query` (`grammar/` as the grammar path).

Before publishing, replace the grammar `repository` in `extension.toml` with a public URL
(for this repo: the repo URL plus `path = "zed-extension/grammar"`).
