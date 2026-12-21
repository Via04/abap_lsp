#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");
const {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  TextDocumentSyncKind,
  CompletionItemKind,
  InsertTextFormat,
  SymbolKind,
} = require("vscode-languageserver/node");
const { TextDocument } = require("vscode-languageserver-textdocument");
const abaplint = require("@abaplint/core");

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

let workspaceRoot = "";
let reg = new abaplint.Registry();
let ls = new abaplint.LanguageServer(reg);
const uriMap = new Map(); // canonical lowercase path -> exact URI registered in abaplint
const diagTimers = new Map();

function canonicalPath(p) {
  let res = path.resolve(p).replace(/\\/g, "/");
  if (process.platform === "win32") res = res.toLowerCase();
  return res;
}

function uriToFsPath(uri) {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri.replace(/^file:\/\/\//i, "").replace(/%3A/gi, ":");
  }
}

function toRegisteredUri(uri) {
  const cp = canonicalPath(uriToFsPath(uri));
  return uriMap.get(cp) || uri;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === "output") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, out);
    else if (/\.(abap|xml|asddls)$/i.test(e.name)) out.push(full);
  }
  return out;
}

function isExcluded(relPath, excludes) {
  const norm = "/" + relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  for (const pat of excludes || []) {
    try {
      if (new RegExp(pat, "i").test(norm)) return true;
    } catch {
      // ignore invalid regex
    }
  }
  return false;
}

function loadWorkspace(rootPath) {
  workspaceRoot = rootPath;
  uriMap.clear();

  let configJson = null;
  const cfgPath = path.join(rootPath, "abaplint.json");
  if (fs.existsSync(cfgPath)) {
    try {
      configJson = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {
      configJson = null;
    }
  }

  const config = configJson
    ? new abaplint.Config(JSON.stringify(configJson))
    : abaplint.Config.getDefault();

  reg = new abaplint.Registry(config);

  const excludes = configJson?.global?.exclude || [];
  const srcDir = fs.existsSync(path.join(rootPath, "src"))
    ? path.join(rootPath, "src")
    : rootPath;

  const projectFiles = [];
  for (const full of walkFiles(srcDir)) {
    const rel = path.relative(rootPath, full);
    if (isExcluded(rel, excludes)) continue;
    const uri = pathToFileURL(full).toString();
    uriMap.set(canonicalPath(full), uri);
    try {
      const content = fs.readFileSync(full, "utf8");
      projectFiles.push(new abaplint.MemoryFile(uri, content));
    } catch {
      // skip unreadable file
    }
  }
  reg.addFiles(projectFiles);

  // Load local dependencies declared in abaplint.json (e.g. local_stubs, .deps/open-abap-core)
  const deps = configJson?.dependencies || [];
  const depFiles = [];
  const loadedDepDirs = new Set();
  for (const dep of deps) {
    if (!dep.folder) continue;
    const depDir = path.resolve(rootPath, dep.folder.replace(/^\//, ""));
    if (!fs.existsSync(depDir) || loadedDepDirs.has(canonicalPath(depDir))) continue;
    loadedDepDirs.add(canonicalPath(depDir));
    const subFiles = walkFiles(depDir);
    for (const full of subFiles) {
      // Respect simple folder globs like /{ddic,sap,external_z}/**/*.*
      if (dep.files && dep.files.includes("{")) {
        const rel = "/" + path.relative(depDir, full).replace(/\\/g, "/");
        const m = dep.files.match(/\{([^}]+)\}/);
        if (m) {
          const allowed = m[1].split(",").map((s) => "/" + s.trim() + "/");
          if (!allowed.some((prefix) => rel.toLowerCase().startsWith(prefix.toLowerCase()))) {
            continue;
          }
        }
      }
      const uri = pathToFileURL(full).toString();
      uriMap.set(canonicalPath(full), uri);
      try {
        depFiles.push(new abaplint.MemoryFile(uri, fs.readFileSync(full, "utf8")));
      } catch {
        // skip
      }
    }
  }
  if (depFiles.length > 0) {
    reg.addDependencies(depFiles);
  }

  reg.parse();
  ls = new abaplint.LanguageServer(reg);
}

function updateDocumentInRegistry(doc) {
  const regUri = toRegisteredUri(doc.uri);
  const cp = canonicalPath(uriToFsPath(doc.uri));
  uriMap.set(cp, regUri);
  const mem = new abaplint.MemoryFile(regUri, doc.getText());
  try {
    reg.updateFile(mem);
    reg.parse();
  } catch {
    try {
      reg.addFile(mem);
      reg.parse();
    } catch {
      // ignore non-ABAP file
    }
  }
}

function scheduleDiagnostics(doc) {
  const key = doc.uri;
  if (diagTimers.has(key)) clearTimeout(diagTimers.get(key));
  diagTimers.set(
    key,
    setTimeout(() => {
      diagTimers.delete(key);
      try {
        updateDocumentInRegistry(doc);
        const regUri = toRegisteredUri(doc.uri);
        const diags = ls.diagnostics({ uri: regUri }) || [];
        connection.sendDiagnostics({ uri: doc.uri, diagnostics: diags });
      } catch {
        // never crash LSP on transient syntax while typing
      }
    }, 250)
  );
}

// ============================================================
// ABAP 7.50+ Keywords & Snippets for Auto-Completion
// ============================================================
const ABAP_KEYWORDS = [
  "DATA", "TYPES", "CONSTANTS", "FIELD-SYMBOLS", "CLASS", "ENDCLASS",
  "INTERFACE", "ENDINTERFACE", "INTERFACES", "METHOD", "ENDMETHOD",
  "METHODS", "CLASS-METHODS", "CLASS-DATA", "PUBLIC SECTION", "PROTECTED SECTION",
  "PRIVATE SECTION", "DEFINITION", "IMPLEMENTATION", "INHERITING FROM",
  "REDEFINITION", "FINAL", "ABSTRACT", "CREATE PUBLIC", "CREATE PROTECTED",
  "CREATE PRIVATE", "LOCAL FRIENDS", "DEFERRED", "FOR TESTING",
  "RISK LEVEL HARMLESS", "DURATION SHORT", "IMPORTING", "EXPORTING",
  "CHANGING", "RETURNING", "RECEIVING", "RAISING", "EXCEPTIONS",
  "OPTIONAL", "DEFAULT", "VALUE", "NEW", "CONV", "CORRESPONDING", "CAST",
  "COND", "SWITCH", "REDUCE", "FILTER", "REF", "EXACT", "BASE", "LET",
  "MAPPING", "EXCEPT", "IF", "ELSEIF", "ELSE", "ENDIF", "CASE", "WHEN",
  "OTHERS", "ENDCASE", "LOOP AT", "ENDLOOP", "ASSIGNING", "REFERENCE INTO",
  "INTO TABLE", "INTO DATA", "APPEND", "INSERT", "MODIFY", "DELETE",
  "READ TABLE", "SORT", "CLEAR", "FREE", "REFRESH", "COLLECT",
  "SELECT", "SELECT SINGLE", "FROM", "WHERE", "FOR ALL ENTRIES IN",
  "INNER JOIN", "LEFT OUTER JOIN", "GROUP BY", "ORDER BY", "UP TO", "ROWS",
  "TRY", "CATCH", "CLEANUP", "ENDTRY", "RAISE EXCEPTION TYPE",
  "RETURN", "CONTINUE", "EXIT", "CHECK", "ASSERT", "MESSAGE",
  "CALL FUNCTION", "CALL METHOD", "CREATE OBJECT", "CREATE DATA",
  "ASSIGN", "ASSIGN COMPONENT", "OF STRUCTURE", "MOVE-CORRESPONDING",
  "SPLIT", "CONCATENATE", "FIND", "REPLACE", "SHIFT", "CONDENSE",
  "STANDARD TABLE OF", "SORTED TABLE OF", "HASHED TABLE OF",
  "WITH UNIQUE KEY", "WITH NON-UNIQUE KEY", "WITH EMPTY KEY", "WITH DEFAULT KEY",
  "WITH UNIQUE SORTED KEY", "WITH NON-UNIQUE SORTED KEY", "WITH UNIQUE HASHED KEY",
  "USING KEY", "COMPONENTS", "BEGIN OF", "END OF", "INCLUDE TYPE",
  "IS INITIAL", "IS NOT INITIAL", "IS BOUND", "IS NOT BOUND",
  "IS ASSIGNED", "IS NOT ASSIGNED", "IS INSTANCE OF", "IS NOT INSTANCE OF",
  "abap_true", "abap_false", "abap_bool", "sy-subrc", "sy-datum", "sy-uzeit",
  "sy-uname", "sy-langu", "sy-mandt", "sy-tabix", "sy-index", "sy-repid",
  "lines(", "xsdbool(", "line_exists(", "line_index(", "condense(",
  "to_upper(", "to_lower(", "substring(", "find(", "strlen(", "xstrlen(",
  "cl_abap_unit_assert=>assert_equals", "cl_abap_unit_assert=>assert_true",
  "cl_abap_unit_assert=>assert_false", "cl_abap_unit_assert=>assert_initial",
  "cl_abap_unit_assert=>assert_not_initial", "cl_abap_unit_assert=>assert_bound",
  "cl_abap_unit_assert=>assert_subrc", "cl_abap_unit_assert=>fail",
];

const ABAP_SNIPPETS = [
  {
    label: "loop-fs",
    detail: "LOOP AT ... ASSIGNING FIELD-SYMBOL(...)",
    insertText: "LOOP AT ${1:lt_table} ASSIGNING FIELD-SYMBOL(<ls_${2:row}>).\n  $0\nENDLOOP.",
  },
  {
    label: "try-catch",
    detail: "TRY ... CATCH ... ENDTRY",
    insertText: "TRY.\n    $0\n  CATCH ${1:cx_root} INTO DATA(lo_ex).\nENDTRY.",
  },
  {
    label: "method-impl",
    detail: "METHOD ... ENDMETHOD.",
    insertText: "METHOD ${1:method_name}.\n  $0\nENDMETHOD.",
  },
  {
    label: "if-block",
    detail: "IF ... ENDIF.",
    insertText: "IF ${1:condition}.\n  $0\nENDIF.",
  },
  {
    label: "value-expr",
    detail: "VALUE #( ... )",
    insertText: "VALUE #( ${1:field} = ${2:val} )",
  },
  {
    label: "cond-expr",
    detail: "COND #( WHEN ... THEN ... ELSE ... )",
    insertText: "COND #( WHEN ${1:cond} THEN ${2:val1} ELSE ${3:val2} )",
  },
  {
    label: "assert-eq",
    detail: "cl_abap_unit_assert=>assert_equals",
    insertText: "cl_abap_unit_assert=>assert_equals( exp = ${1:lv_exp}\n                                    act = ${2:lv_act} ).",
  },
  {
    label: "test-class",
    detail: "ABAP Unit test class boilerplate",
    insertText: [
      "CLASS ltc_${1:name} DEFINITION DEFERRED.",
      "CLASS ${2:zcl_class} DEFINITION LOCAL FRIENDS ltc_${1:name}.",
      "",
      "CLASS ltc_${1:name} DEFINITION",
      "  FOR TESTING RISK LEVEL HARMLESS DURATION SHORT.",
      "  PRIVATE SECTION.",
      "    METHODS setup.",
      "    METHODS teardown.",
      "    METHODS test_${3:case} FOR TESTING.",
      "ENDCLASS.",
      "",
      "CLASS ltc_${1:name} IMPLEMENTATION.",
      "  METHOD setup.",
      "  ENDMETHOD.",
      "  METHOD teardown.",
      "  ENDMETHOD.",
      "  METHOD test_${3:case}.",
      "    $0",
      "  ENDMETHOD.",
      "ENDCLASS.",
    ].join("\n"),
  },
];

function extractClassMembers(objDef, isStatic) {
  const items = [];
  const seen = new Set();
  const push = (label, kind, detail, insertText) => {
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      label,
      kind,
      detail,
      insertText: insertText || label,
      insertTextFormat: insertText ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
    });
  };

  try {
    const md = objDef.getMethodDefinitions?.();
    if (md) {
      for (const m of md.getAll() || []) {
        if (isStatic && !m.isStatic()) continue;
        const name = m.getName().toLowerCase();
        const params = m.getParameters?.();
        const imp = params?.getImporting?.() || [];
        const exp = params?.getExporting?.() || [];
        const ret = params?.getReturning?.();
        const sigParts = [];
        if (imp.length) sigParts.push("IMP: " + imp.map((p) => p.getName().toLowerCase()).join(", "));
        if (exp.length) sigParts.push("EXP: " + exp.map((p) => p.getName().toLowerCase()).join(", "));
        if (ret) sigParts.push("RET: " + ret.getName().toLowerCase());
        const snippet = imp.length || exp.length ? `${name}( $0 )` : `${name}( )`;
        push(name, CompletionItemKind.Method, sigParts.join(" | ") || "method", snippet);
      }
    }
    const attrs = objDef.getAttributes?.();
    if (attrs) {
      const list = isStatic
        ? [...(attrs.getStatic?.() || []), ...(attrs.getConstants?.() || [])]
        : [...(attrs.getInstance?.() || []), ...(attrs.getStatic?.() || []), ...(attrs.getConstants?.() || [])];
      for (const a of list) {
        const isConst = a.getValue !== undefined && a.getValue() !== undefined;
        push(
          a.getName().toLowerCase(),
          isConst ? CompletionItemKind.Constant : CompletionItemKind.Field,
          a.getType?.()?.toText?.(0) || ""
        );
      }
    }
    const tdefs = objDef.getTypeDefinitions?.();
    if (tdefs) {
      for (const t of tdefs.getAll?.() || []) {
        push(t.getName().toLowerCase(), CompletionItemKind.Struct, t.type?.toText?.(0) || "type");
      }
    }
  } catch {
    // ignore partial AST errors
  }
  return items;
}

function extractStructFields(typeObj) {
  const items = [];
  try {
    let t = typeObj;
    if (t instanceof abaplint.BasicTypes.DataReference) t = t.getType();
    if (t instanceof abaplint.BasicTypes.StructureType) {
      for (const c of t.getComponents()) {
        items.push({
          label: c.name.toLowerCase(),
          kind: CompletionItemKind.Field,
          detail: c.type?.toText?.(0) || "",
        });
      }
    }
  } catch {
    // ignore
  }
  return items;
}

function findScopeAt(spaghetti, filename, row1, col1) {
  try {
    const found = spaghetti.lookupPosition(new abaplint.Position(row1, col1), filename);
    if (found) return found;
  } catch {
    // fallback to top
  }
  return spaghetti.getTop();
}

function resolveObjDef(name, scope) {
  if (!name) return null;
  const upper = name.toUpperCase();
  return (
    scope?.findClassDefinition?.(upper) ||
    scope?.findInterfaceDefinition?.(upper) ||
    reg.getObject("CLAS", upper)?.getDefinition?.() ||
    reg.getObject("INTF", upper)?.getDefinition?.() ||
    null
  );
}

function getCompletions(doc, position) {
  const items = [];
  const seen = new Set();
  const addUnique = (item) => {
    const key = `${item.kind}:${item.label.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  const line = doc.getText({
    start: { line: position.line, character: 0 },
    end: position,
  });

  const regUri = toRegisteredUri(doc.uri);
  const abapObj = reg.findObjectForFile(reg.getFileByName(regUri));
  let spaghetti = null;
  let scope = null;

  if (abapObj) {
    try {
      spaghetti = new abaplint.SyntaxLogic(reg, abapObj).run().spaghetti;
      scope = findScopeAt(spaghetti, regUri, position.line + 1, position.character + 1);
    } catch {
      spaghetti = null;
    }
  }

  // Case 1: Static access `classname=>` or `intfname=>`
  const staticMatch = line.match(/([a-zA-Z_\/][a-zA-Z0-9_\/]*)=>[a-zA-Z0-9_~]*$/);
  if (staticMatch) {
    const def = resolveObjDef(staticMatch[1], scope);
    if (def) extractClassMembers(def, true).forEach(addUnique);
    return items;
  }

  // Case 2: Instance access `lo_var->` or `lr_ref->` or `me->` or `super->`
  const arrowMatch = line.match(/(<[a-zA-Z0-9_]+>|[a-zA-Z_][a-zA-Z0-9_]*)->[a-zA-Z0-9_~]*$/);
  if (arrowMatch && scope) {
    const varName = arrowMatch[1];
    const v = scope.findVariable(varName);
    if (v) {
      const vType = v.getType();
      if (vType instanceof abaplint.BasicTypes.ObjectReferenceType) {
        const def = resolveObjDef(vType.getIdentifierName(), scope);
        if (def) extractClassMembers(def, false).forEach(addUnique);
      } else if (vType instanceof abaplint.BasicTypes.DataReference) {
        extractStructFields(vType).forEach(addUnique);
      }
    } else if (varName.toLowerCase() === "me" && abapObj && typeof abapObj.getDefinition === "function") {
      const def = abapObj.getDefinition();
      if (def) extractClassMembers(def, false).forEach(addUnique);
    }
    return items;
  }

  // Case 3: Structure field access `ls_struct-` or `<ls_row>-`
  const dashMatch = line.match(/(<[a-zA-Z0-9_]+>|[a-zA-Z_][a-zA-Z0-9_]*)-[a-zA-Z0-9_]*$/);
  if (dashMatch && scope) {
    const varName = dashMatch[1];
    const v = scope.findVariable(varName);
    if (v) {
      extractStructFields(v.getType()).forEach(addUnique);
      if (items.length > 0) return items;
    }
  }

  // Case 4: General completion — local scope vars, methods, types + global objects + keywords/snippets
  if (scope) {
    let cur = scope;
    while (cur) {
      const data = cur.getData();
      for (const [vName, vId] of Object.entries(data.vars || {})) {
        addUnique({
          label: vName.toLowerCase(),
          kind: CompletionItemKind.Variable,
          detail: vId?.getType?.()?.toText?.(0) || "var",
        });
      }
      for (const [tName] of Object.entries(data.types || {})) {
        addUnique({
          label: tName.toLowerCase(),
          kind: CompletionItemKind.Struct,
          detail: "type",
        });
      }
      for (const [cName] of Object.entries(data.cdefs || {})) {
        addUnique({
          label: cName.toLowerCase(),
          kind: CompletionItemKind.Class,
          detail: "local class",
        });
      }
      for (const [iName] of Object.entries(data.idefs || {})) {
        addUnique({
          label: iName.toLowerCase(),
          kind: CompletionItemKind.Interface,
          detail: "local interface",
        });
      }
      cur = cur.getParent();
    }
    // Also add current class's own methods/attributes
    if (abapObj && typeof abapObj.getDefinition === "function") {
      const def = abapObj.getDefinition();
      if (def) extractClassMembers(def, false).forEach(addUnique);
    }
  }

  // Global objects in registry (classes, interfaces, DDIC)
  const prefixMatch = line.match(/([a-zA-Z_\/][a-zA-Z0-9_\/]*)$/);
  const prefix = (prefixMatch ? prefixMatch[1] : "").toLowerCase();
  if (prefix.length >= 2) {
    let count = 0;
    for (const obj of reg.getObjects()) {
      const name = obj.getName().toLowerCase();
      if (!name.includes(prefix)) continue;
      const t = obj.getType();
      let kind = CompletionItemKind.Reference;
      if (t === "CLAS") kind = CompletionItemKind.Class;
      else if (t === "INTF") kind = CompletionItemKind.Interface;
      else if (t === "TABL" || t === "TTYP" || t === "DTEL" || t === "DOMA") kind = CompletionItemKind.Struct;
      else continue;
      addUnique({ label: name, kind, detail: t });
      if (++count > 80) break;
    }
  }

  // Snippets & ABAP Keywords
  for (const s of ABAP_SNIPPETS) {
    addUnique({
      label: s.label,
      kind: CompletionItemKind.Snippet,
      detail: s.detail,
      insertText: s.insertText,
      insertTextFormat: InsertTextFormat.Snippet,
    });
  }
  for (const kw of ABAP_KEYWORDS) {
    addUnique({
      label: kw,
      kind: CompletionItemKind.Keyword,
      detail: "ABAP",
    });
  }

  return items;
}

// ============================================================
// LSP Lifecycle & Request Handlers
// ============================================================
connection.onInitialize((params) => {
  const rootUri = params.rootUri || params.workspaceFolders?.[0]?.uri;
  const rootPath = rootUri ? uriToFsPath(rootUri) : process.cwd();
  loadWorkspace(rootPath);

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Full,
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      implementationProvider: true,
      documentSymbolProvider: true,
      documentHighlightProvider: true,
      documentFormattingProvider: true,
      codeActionProvider: true,
      renameProvider: { prepareProvider: true },
      completionProvider: {
        triggerCharacters: [">", "-", "~", ":"],
        resolveProvider: false,
      },
    },
  };
});

documents.onDidOpen((e) => scheduleDiagnostics(e.document));
documents.onDidChangeContent((e) => scheduleDiagnostics(e.document));
documents.onDidSave((e) => scheduleDiagnostics(e.document));

// ============================================================
// Fallback Registry (for files excluded by abaplint.json) &
// Rich DocumentSymbol Extraction
// ============================================================
let fallbackCache = null;

function findAbapFileInRegistry(targetReg, uri) {
  const file = targetReg.getFileByName(uri);
  if (!file) return null;
  const obj = targetReg.findObjectForFile(file);
  if (!obj || typeof obj.getABAPFiles !== "function") return null;
  const upper = uri.toUpperCase();
  for (const af of obj.getABAPFiles()) {
    if (af.getFilename().toUpperCase() === upper) {
      return af;
    }
  }
  return null;
}

function getOpenDocTextByPath(fsPath) {
  const targetCp = canonicalPath(fsPath);
  for (const d of documents.all()) {
    if (canonicalPath(uriToFsPath(d.uri)) === targetCp) {
      return { text: d.getText(), version: "open:" + d.version };
    }
  }
  return null;
}

function readFileWithStamp(fsPath) {
  const open = getOpenDocTextByPath(fsPath);
  if (open) return open;
  try {
    const stat = fs.statSync(fsPath);
    const text = fs.readFileSync(fsPath, "utf8");
    return { text, version: "disk:" + stat.mtimeMs + ":" + stat.size };
  } catch {
    return null;
  }
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectRelatedIncludePaths(fsPath, docText) {
  const dir = path.dirname(fsPath);
  const base = path.basename(fsPath).toLowerCase();
  const relatedSet = new Set([path.resolve(fsPath)]);
  const siblingCPaths = [];

  if (!fs.existsSync(dir)) {
    return { files: Array.from(relatedSet), siblingCPaths };
  }

  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(dir);
  } catch {
    return { files: Array.from(relatedSet), siblingCPaths };
  }

  const addIfExists = (filePath) => {
    const resolved = path.resolve(filePath);
    if (fs.existsSync(resolved)) {
      relatedSet.add(resolved);
      return true;
    }
    return false;
  };

  const addSiblingXml = (abapPath) => {
    if (abapPath.toLowerCase().endsWith(".abap")) {
      addIfExists(abapPath.slice(0, -5) + ".xml");
    }
  };

  // Case 1: Function group files (<fugr>.fugr.*.abap)
  const fugrMatch = base.match(/^([^.]+)\.fugr\..*\.abap$/);
  if (fugrMatch) {
    const fugr = fugrMatch[1];
    addIfExists(path.join(dir, fugr + ".fugr.xml"));
    const fugrPrefix = fugr + ".fugr.";
    for (const entry of dirEntries) {
      const low = entry.toLowerCase();
      if (!low.startsWith(fugrPrefix)) continue;
      if (
        low === fugrPrefix + "sapl" + fugr + ".abap" ||
        low === fugrPrefix + "l" + fugr + "top.abap" ||
        /[cdp]\d\d\.abap$/.test(low)
      ) {
        const full = path.join(dir, entry);
        addIfExists(full);
        if (/[cdp]\d\d\.abap$/.test(low) && canonicalPath(full) !== canonicalPath(fsPath)) {
          siblingCPaths.push(path.resolve(full));
        }
      }
    }
  } else if (!/\.(clas|intf)\./.test(base)) {
    // Case 2: Report / Program / Include files — bicycle trick for all sibling c??.abap / c??.prog.abap
    const stem = base.replace(/(\.prog)?\.abap$/, "");
    const progPrefix = stem.replace(/(_?(?:c|d|p|s|e|f|o|i)\d\d|_?top)$/i, "");

    // Main report if present
    if (progPrefix) {
      const mainProg = path.join(dir, progPrefix + ".prog.abap");
      if (addIfExists(mainProg)) addSiblingXml(mainProg);
      const mainPlain = path.join(dir, progPrefix + ".abap");
      if (addIfExists(mainPlain)) addSiblingXml(mainPlain);
    }

    // All sibling c?? includes matching <progPrefix>_?c??(.prog)?.abap (or literal c??.abap)
    const cPattern = progPrefix
      ? new RegExp("^" + escapeRegex(progPrefix) + "_?c[0-9a-z]{2}(\\.prog)?\\.abap$", "i")
      : /^_?c[0-9a-z]{2}(\.prog)?\.abap$/i;

    for (const entry of dirEntries) {
      if (cPattern.test(entry)) {
        const full = path.join(dir, entry);
        addIfExists(full);
        addSiblingXml(full);
        if (canonicalPath(full) !== canonicalPath(fsPath)) {
          siblingCPaths.push(path.resolve(full));
        }
      }
    }

    // Also resolve explicit INCLUDE <name>. statements from opened doc and main program
    const textsToScan = [docText || ""];
    if (progPrefix) {
      const mainProg = path.join(dir, progPrefix + ".prog.abap");
      if (fs.existsSync(mainProg) && canonicalPath(mainProg) !== canonicalPath(fsPath)) {
        try {
          textsToScan.push(fs.readFileSync(mainProg, "utf8"));
        } catch {
          // ignore
        }
      }
    }
    const incRe = /^\s*INCLUDE\s+([a-zA-Z0-9_/]+)\s*\./gim;
    for (const txt of textsToScan) {
      let m;
      while ((m = incRe.exec(txt)) !== null) {
        const incName = m[1].toLowerCase();
        const p1 = path.join(dir, incName + ".prog.abap");
        const p2 = path.join(dir, incName + ".abap");
        if (addIfExists(p1)) addSiblingXml(p1);
        else if (addIfExists(p2)) addSiblingXml(p2);
      }
    }
  }

  // Always add matching .xml for the opened file itself
  addSiblingXml(fsPath);

  siblingCPaths.sort((a, b) => a.localeCompare(b));
  return { files: Array.from(relatedSet), siblingCPaths };
}

function getFallbackContext(uri, doc) {
  const fsPath = uriToFsPath(uri);
  const docText = doc ? doc.getText() : readFileWithStamp(fsPath)?.text || "";
  const { files, siblingCPaths } = collectRelatedIncludePaths(fsPath, docText);

  const loaded = [];
  const stampParts = [];
  for (const f of files) {
    const item = readFileWithStamp(f);
    if (!item) continue;
    const fUri = pathToFileURL(f).toString();
    loaded.push({ fsPath: f, uri: fUri, text: item.text });
    stampParts.push(canonicalPath(f) + "=" + item.version);
  }
  const stamp = stampParts.sort().join("|");

  if (fallbackCache && fallbackCache.stamp === stamp) {
    const activeUri = fallbackCache.uriMap.get(canonicalPath(fsPath)) || pathToFileURL(fsPath).toString();
    return {
      activeReg: fallbackCache.reg,
      activeLs: fallbackCache.ls,
      activeUri,
      abapFile: findAbapFileInRegistry(fallbackCache.reg, activeUri),
      siblingCPaths,
      uriMap: fallbackCache.uriMap,
      isFallback: true,
    };
  }

  const fbReg = new abaplint.Registry();
  const fbUriMap = new Map();
  const memFiles = [];
  for (const item of loaded) {
    fbUriMap.set(canonicalPath(item.fsPath), item.uri);
    memFiles.push(new abaplint.MemoryFile(item.uri, item.text));
  }
  fbReg.addFiles(memFiles);
  fbReg.parse();
  const fbLs = new abaplint.LanguageServer(fbReg);

  fallbackCache = { stamp, reg: fbReg, ls: fbLs, uriMap: fbUriMap };
  const activeUri = fbUriMap.get(canonicalPath(fsPath)) || pathToFileURL(fsPath).toString();
  return {
    activeReg: fbReg,
    activeLs: fbLs,
    activeUri,
    abapFile: findAbapFileInRegistry(fbReg, activeUri),
    siblingCPaths,
    uriMap: fbUriMap,
    isFallback: true,
  };
}

function resolveContext(uri, doc) {
  if (doc) updateDocumentInRegistry(doc);
  const regUri = toRegisteredUri(uri);
  const af = findAbapFileInRegistry(reg, regUri);
  if (af) {
    const fsPath = uriToFsPath(uri);
    const { siblingCPaths } = collectRelatedIncludePaths(fsPath, doc ? doc.getText() : "");
    return {
      activeReg: reg,
      activeLs: ls,
      activeUri: regUri,
      abapFile: af,
      siblingCPaths,
      uriMap,
      isFallback: false,
    };
  }
  return getFallbackContext(uri, doc);
}

function idSelectionRange(id) {
  const start = id.getStart();
  const name = id.getName() || "";
  const line = Math.max(0, start.getRow() - 1);
  const col = Math.max(0, start.getCol() - 1);
  return {
    start: { line, character: col },
    end: { line, character: col + name.length },
  };
}

function tokenSelectionRange(token) {
  const start = token.getStart();
  const str = token.getStr() || "";
  const line = Math.max(0, start.getRow() - 1);
  const col = Math.max(0, start.getCol() - 1);
  return {
    start: { line, character: col },
    end: { line, character: col + str.length },
  };
}

function findBlockEndRange(statements, startPos, endClassName, fallbackRange) {
  for (const s of statements) {
    const first = s.getFirstToken();
    if (!first || first.getStart().isBefore(startPos)) continue;
    if (s.get().constructor.name === endClassName) {
      const end = s.getLastToken().getEnd();
      const endLine = Math.max(fallbackRange.end.line, end.getRow() - 1);
      const endChar =
        endLine === fallbackRange.end.line
          ? Math.max(fallbackRange.end.character, Math.max(0, end.getCol() - 1))
          : Math.max(0, end.getCol() - 1);
      return {
        start: fallbackRange.start,
        end: { line: endLine, character: endChar },
      };
    }
  }
  return fallbackRange;
}

function buildDefChildren(defObj) {
  const children = [];
  const constKeys = new Set();

  for (const c of defObj.constants || []) {
    if (!c.identifier) continue;
    const sr = idSelectionRange(c.identifier);
    const key = sr.start.line + ":" + (c.name || "").toLowerCase();
    constKeys.add(key);
    children.push({
      name: c.identifier.getName(),
      kind: SymbolKind.Constant,
      range: sr,
      selectionRange: sr,
      children: [],
    });
  }

  for (const a of defObj.attributes || []) {
    if (!a.identifier) continue;
    const sr = idSelectionRange(a.identifier);
    const key = sr.start.line + ":" + (a.name || "").toLowerCase();
    if (constKeys.has(key)) continue;
    children.push({
      name: a.identifier.getName(),
      kind: SymbolKind.Property,
      range: sr,
      selectionRange: sr,
      children: [],
    });
  }

  for (const m of defObj.methods || []) {
    if (!m.identifier) continue;
    const sr = idSelectionRange(m.identifier);
    children.push({
      name: m.identifier.getName(),
      kind: SymbolKind.Method,
      range: sr,
      selectionRange: sr,
      children: [],
    });
  }

  children.sort((a, b) => a.selectionRange.start.line - b.selectionRange.start.line);
  return children;
}

function extractDocumentSymbols(abapFile) {
  if (!abapFile) return [];
  const info = abapFile.getInfo();
  const statements = abapFile.getStatements();
  const symbols = [];

  const classDefs = info.listClassDefinitions() || [];
  const classImpls = info.listClassImplementations() || [];
  const defNames = new Set(classDefs.map((c) => (c.name || "").toLowerCase()));
  const implNames = new Set(classImpls.map((c) => (c.name || "").toLowerCase()));

  // Interfaces (local lif_* and global *.intf.abap)
  for (const intf of info.listInterfaceDefinitions() || []) {
    if (!intf.identifier) continue;
    const sr = idSelectionRange(intf.identifier);
    const range = findBlockEndRange(statements, intf.identifier.getStart(), "EndInterface", sr);
    symbols.push({
      name: intf.identifier.getName(),
      kind: SymbolKind.Interface,
      range,
      selectionRange: sr,
      children: buildDefChildren(intf),
    });
  }

  // Class definitions (local and global)
  for (const cla of classDefs) {
    if (!cla.identifier) continue;
    const sr = idSelectionRange(cla.identifier);
    const range = findBlockEndRange(statements, cla.identifier.getStart(), "EndClass", sr);
    const baseName = cla.identifier.getName();
    const label = implNames.has((cla.name || "").toLowerCase()) ? baseName + " (def)" : baseName;
    symbols.push({
      name: label,
      kind: SymbolKind.Class,
      range,
      selectionRange: sr,
      children: buildDefChildren(cla),
    });
  }

  // Class implementations (local and global)
  for (const cla of classImpls) {
    if (!cla.identifier) continue;
    const sr = idSelectionRange(cla.identifier);
    const range = findBlockEndRange(statements, cla.identifier.getStart(), "EndClass", sr);
    const baseName = cla.identifier.getName();
    const label = defNames.has((cla.name || "").toLowerCase()) ? baseName + " (impl)" : baseName;

    const children = [];
    for (const m of cla.methods || []) {
      const msr = idSelectionRange(m);
      const mrange = findBlockEndRange(statements, m.getStart(), "EndMethod", msr);
      children.push({
        name: m.getName(),
        kind: SymbolKind.Method,
        range: mrange,
        selectionRange: msr,
        children: [],
      });
    }
    children.sort((a, b) => a.selectionRange.start.line - b.selectionRange.start.line);

    symbols.push({
      name: label,
      kind: SymbolKind.Class,
      range,
      selectionRange: sr,
      children,
    });
  }

  // FORMs
  for (const form of info.listFormDefinitions() || []) {
    if (!form.identifier) continue;
    const sr = idSelectionRange(form.identifier);
    const range = findBlockEndRange(statements, form.identifier.getStart(), "EndForm", sr);
    symbols.push({
      name: form.identifier.getName(),
      kind: SymbolKind.Function,
      range,
      selectionRange: sr,
      children: [],
    });
  }

  // FUNCTION modules & PBO/PAI MODULEs
  for (const s of statements) {
    const cname = s.get().constructor.name;
    if (cname === "FunctionModule") {
      const tokens = s.getTokens();
      if (tokens.length >= 2) {
        const sr = tokenSelectionRange(tokens[1]);
        const range = findBlockEndRange(statements, tokens[1].getStart(), "EndFunction", sr);
        symbols.push({
          name: tokens[1].getStr(),
          kind: SymbolKind.Function,
          range,
          selectionRange: sr,
          children: [],
        });
      }
    } else if (cname === "Module") {
      const tokens = s.getTokens();
      if (tokens.length >= 2) {
        const sr = tokenSelectionRange(tokens[1]);
        const range = findBlockEndRange(statements, tokens[1].getStart(), "EndModule", sr);
        symbols.push({
          name: tokens[1].getStr(),
          kind: SymbolKind.Module,
          range,
          selectionRange: sr,
          children: [],
        });
      }
    }
  }

  symbols.sort((a, b) => a.selectionRange.start.line - b.selectionRange.start.line);
  return symbols;
}

function flattenToSymbolInformation(docSymbols, uri, containerName, out = []) {
  for (const sym of docSymbols) {
    out.push({
      name: sym.name,
      kind: sym.kind,
      containerName: containerName || undefined,
      location: {
        uri,
        range: sym.selectionRange || sym.range,
      },
    });
    if (sym.children && sym.children.length > 0) {
      flattenToSymbolInformation(sym.children, uri, sym.name, out);
    }
  }
  return out;
}

connection.onHover((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    return ctx.activeLs.hover({
      textDocument: { uri: ctx.activeUri },
      position: params.position,
    });
  } catch {
    return null;
  }
});

connection.onDefinition((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    return ctx.activeLs.gotoDefinition({
      textDocument: { uri: ctx.activeUri },
      position: params.position,
    });
  } catch {
    return null;
  }
});

connection.onReferences((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    return ctx.activeLs.references({
      textDocument: { uri: ctx.activeUri },
      position: params.position,
    });
  } catch {
    return [];
  }
});

connection.onImplementation((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    return ctx.activeLs.implementation({
      textDocument: { uri: ctx.activeUri },
      position: params.position,
    });
  } catch {
    return [];
  }
});

connection.onDocumentSymbol((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    const ownSymbols = extractDocumentSymbols(ctx.abapFile);
    if (ownSymbols.length > 0) {
      return ownSymbols;
    }

    // If opened file has no symbols of its own (e.g. main REPORT with INCLUDE *_c01/_c02/_c03),
    // aggregate symbols from sibling c?? includes so Telescope can jump directly into them.
    if (ctx.siblingCPaths.length > 0) {
      const aggregated = [];
      for (const sibPath of ctx.siblingCPaths) {
        const sibUri = ctx.uriMap.get(canonicalPath(sibPath)) || pathToFileURL(sibPath).toString();
        let sibAf = findAbapFileInRegistry(ctx.activeReg, sibUri);
        if (!sibAf && !ctx.isFallback) {
          const fb = getFallbackContext(params.textDocument.uri, doc);
          const fbSibUri = fb.uriMap.get(canonicalPath(sibPath)) || sibUri;
          sibAf = findAbapFileInRegistry(fb.activeReg, fbSibUri);
          if (sibAf) {
            flattenToSymbolInformation(extractDocumentSymbols(sibAf), fbSibUri, null, aggregated);
            continue;
          }
        }
        if (sibAf) {
          flattenToSymbolInformation(extractDocumentSymbols(sibAf), sibUri, null, aggregated);
        }
      }
      if (aggregated.length > 0) {
        return aggregated;
      }
    }

    return [];
  } catch {
    return [];
  }
});

connection.onDocumentHighlight((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    return ctx.activeLs.documentHighlight({
      textDocument: { uri: ctx.activeUri },
      position: params.position,
    });
  } catch {
    return [];
  }
});

connection.onDocumentFormatting((params) => {
  try {
    const doc = documents.get(params.textDocument.uri);
    const ctx = resolveContext(params.textDocument.uri, doc);
    return ctx.activeLs.documentFormatting({
      textDocument: { uri: ctx.activeUri },
    });
  } catch {
    return [];
  }
});

connection.onCodeAction((params) => {
  try {
    return ls.codeActions({
      textDocument: { uri: toRegisteredUri(params.textDocument.uri) },
      range: params.range,
      context: params.context,
    });
  } catch {
    return [];
  }
});

connection.onPrepareRename((params) => {
  try {
    return ls.prepareRename({
      textDocument: { uri: toRegisteredUri(params.textDocument.uri) },
      position: params.position,
    });
  } catch {
    return null;
  }
});

connection.onRenameRequest((params) => {
  try {
    return ls.rename({
      textDocument: { uri: toRegisteredUri(params.textDocument.uri) },
      position: params.position,
      newName: params.newName,
    });
  } catch {
    return null;
  }
});

function getDocForUri(uri) {
  let doc = documents.get(uri);
  if (doc) return doc;
  const targetCp = canonicalPath(uriToFsPath(uri));
  for (const d of documents.all()) {
    if (canonicalPath(uriToFsPath(d.uri)) === targetCp) return d;
  }
  const f = reg.getFileByName(toRegisteredUri(uri));
  if (f) return TextDocument.create(uri, "abap", 1, f.getRaw());
  return null;
}

connection.onCompletion((params) => {
  try {
    const doc = getDocForUri(params.textDocument.uri);
    if (!doc) return [];
    updateDocumentInRegistry(doc);
    return getCompletions(doc, params.position);
  } catch (err) {
    connection.console.error("onCompletion error: " + (err?.stack || err));
    return [];
  }
});

documents.listen(connection);
connection.listen();
