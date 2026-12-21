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
git clone https://github.com/Via04/abap_lsp.git <path_to_abap_lsp>
cd <path_to_abap_lsp>
npm install
```

No build step is needed — `server.js` is plain JS and runs directly from the repository root (`<path_to_abap_lsp>/server.js`).

## Neovim (`nvim-lspconfig` / Neovim 0.11+)

```lua
vim.lsp.config("abaplint", {
  cmd = { "node", "<path_to_abap_lsp>/server.js", "--stdio" },
  filetypes = { "abap" },
  root_markers = { "abaplint.json", ".abapgit.xml", ".git" },
})
vim.lsp.enable("abaplint")
```

## ABAP Unit Test Runners & Scripts (`runners/`)

- `runners/abap_single_unit.mjs` — runs/debugs a single ABAP Unit test (by class/method filter) over transpiled `open-abap` `output/`, including FUGR local test classes. Used by Neovim DAP (`pwa-node`).
  ```bash
  node <path_to_abap_lsp>/runners/abap_single_unit.mjs --root <repo> <method_or_class_filter>
  ```
- `runners/run-fugr-tests.mjs` — standalone runner & `discoverSuites()` helper for `FOR TESTING` local classes inside function groups (`*.fugr.*`), which `@abaplint/transpiler-cli` omits from `output/index.mjs`.
- `runners/db-setup.mjs` — initializes in-memory SQLite `DEFAULT` DB connection for `open-abap` and seeds `local_fixtures/*.txt`.
- `runners/post-transpile.mjs` — post-transpile workarounds for `@abaplint/transpiler-cli` (`if_fdt_types.name`, `FREE MEMORY ID` interface constant prefix).
