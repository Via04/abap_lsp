# abap_lsp

Local ABAP Language Server (`--stdio`) built on `@abaplint/core` and `vscode-languageserver`.

## Features

- Live diagnostics using project `abaplint.json` (plus local dependencies/stubs)
- ABAP 7.50+ keyword, snippet, and class/interface member auto-completion (`->`, `=>`, `~`)
- Hover, go-to-definition, references, implementations, document highlight, code actions, rename, formatting
- Rich `textDocument/documentSymbol` outline: global & local classes (def/impl), interfaces (`lif_*` / `*.intf.abap`), methods, attributes, constants, `FORM`s, `FUNCTION` modules, and `MODULE`s
- Fallback registry for files excluded in `abaplint.json` (`global.exclude`), automatically loading sibling `*_c??(.prog)?.abap` / FUGR includes and `.xml` metadata so outline, hover, and go-to-definition work across split includes

## Setup

```bash
npm install
```

## Neovim (`nvim-lspconfig` / Neovim 0.11+)

```lua
vim.lsp.config("abaplint", {
  cmd = { "node", "C:/dev/projects/abap_lsp/server.js", "--stdio" },
  filetypes = { "abap" },
  root_markers = { "abaplint.json", ".abapgit.xml", ".git" },
})
vim.lsp.enable("abaplint")
```
