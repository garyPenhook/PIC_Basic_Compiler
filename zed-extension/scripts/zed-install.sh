#!/usr/bin/env bash
# One-shot setup of the basil Zed environment. Safe to re-run.
#   - generates the tree-sitter parser (needs `tree-sitter` on PATH)
#   - publishes ./grammar as a local git repo and pins extension.toml to it
#   - links basil-lsp into ~/.local/bin and merges the tasks into ~/.config/zed/tasks.json
# The snippets come with the extension (snippets/basil.json); key bindings are not installed (see README.md).
# Then in Zed: command palette -> "zed: install dev extension" -> pick this zed-extension folder.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
zed_cfg="${XDG_CONFIG_HOME:-$HOME/.config}/zed"
mirror="${XDG_DATA_HOME:-$HOME/.local/share}/basil-zed/tree-sitter-basil"

command -v tree-sitter >/dev/null || { echo "tree-sitter CLI not found (cargo install tree-sitter-cli)" >&2; exit 1; }
(cd "$here/grammar" && tree-sitter generate)

mkdir -p "$mirror" "$HOME/.local/bin" "$zed_cfg"
rsync -a --delete --exclude .git "$here/grammar/" "$mirror/"
(cd "$mirror" && { [ -d .git ] || git init -q; } && git add -A &&
  { git diff --cached --quiet || git -c user.name=basil -c user.email=basil@localhost commit -qm "basil grammar"; })
rev="$(git -C "$mirror" rev-parse HEAD)"
sed -i -E "s|^repository = \"file://.*\"|repository = \"file://$mirror\"|; s|^rev = \".*\"|rev = \"$rev\"|" "$here/extension.toml"

ln -sf "$here/lsp/basil-lsp.js" "$HOME/.local/bin/basil-lsp"
chmod +x "$here/lsp/basil-lsp.js"
# Older versions of this script copied the snippets into the user's folder; the extension now brings them, so that copy
# would list every snippet twice. Remove it only when it is unchanged from what was installed.
old_snippets="$zed_cfg/snippets/basil.json"
if [ -f "$old_snippets" ]; then
  if [ "$(sha256sum < "$old_snippets" | cut -d' ' -f1)" = 9c215a7397817c46a941785365e3f9e8bd021be9cefd94444c76eee1547ed1d6 ]; then
    rm "$old_snippets"
    echo "removed $old_snippets (the extension brings the snippets now)"
  else
    echo "note: $old_snippets differs from the copy older versions installed; remove it if snippets appear twice"
  fi
fi

node - "$here/config/tasks.json" "$zed_cfg/tasks.json" <<'JS'
const fs = require('fs');
const [src, dst] = process.argv.slice(2);
const ours = JSON.parse(fs.readFileSync(src, 'utf8'));
const have = fs.existsSync(dst) ? JSON.parse(fs.readFileSync(dst, 'utf8')) : [];
const labels = new Set(ours.map((t) => t.label));
fs.writeFileSync(dst, JSON.stringify(have.filter((t) => !labels.has(t.label)).concat(ours), null, 2) + '\n');
JS
echo "done. rev $rev"
