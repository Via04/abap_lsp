// run-fugr-tests.mjs
// Local ABAP Unit runner for test classes that live inside FUNCTION GROUPS (FUGR).
//
// Why: @abaplint/transpiler-cli generates output/index.mjs only for global classes
// (*.clas.testclasses.abap) and programs. Local test classes in function group
// includes are transpiled, but never executed. This script closes that gap.
//
// Features:
//   * Test classes/methods are detected from ABAP source by `FOR TESTING`
//     (not by name prefix); chained `METHODS:` statements are supported.
//   * ABSTRACT test classes are not instantiated; their test methods are
//     inherited by concrete local subclasses (INHERITING FROM).
//   * class_setup / class_teardown (static) and setup / teardown (instance)
//     fixtures; teardown runs even when the test method fails.
//   * RISK LEVEL flags: --skip-critical / --only-critical (same as index.mjs).
//   * Skip list: abap_transpile.json -> options.skip entries with
//     "object": "<FUGR NAME>" are honoured.
//   * A failing test does not stop the run; summary + non-zero exit code.
//
// Usage (from repository root, after `abap_transpile`):
//   node scripts/run-fugr-tests.mjs                 // auto-detect transpiled FUGRs with tests
//   node scripts/run-fugr-tests.mjs zfg_my_group    // only given function group(s)
//   node scripts/run-fugr-tests.mjs --config abap_transpile.json --skip-critical
//
// Requirements: the function group must be transpiled (not excluded by
// exclude_filter in abap_transpile.json) and "write_unit_tests": true.
// Do NOT include function groups with dynpros / SM30 maintenance views.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
let configFile = "abap_transpile.json";
let skipCritical = false;
let onlyCritical = false;
const requested = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--config") configFile = argv[++i];
  else if (a === "--skip-critical") skipCritical = true;
  else if (a === "--only-critical") onlyCritical = true;
  else if (a === "--help" || a === "-h") {
    console.log("Usage: node scripts/run-fugr-tests.mjs [fugr ...] [--config file] [--skip-critical|--only-critical]");
    process.exit(0);
  } else requested.push(a.toLowerCase());
}

let root = process.cwd();
let inputFolder;
let outputFolder;
let skipList = [];
let quiet = false;

function loadConfig() {
  const config = JSON.parse(fs.readFileSync(path.resolve(root, configFile), "utf8").replace(/^\uFEFF/, ""));
  inputFolder = path.resolve(root, config.input_folder || "src");
  outputFolder = path.resolve(root, config.output_folder || "output");
  skipList = ((config.options && config.options.skip) || []).map((s) => ({
    object: String(s.object || "").toUpperCase(),
    class: String(s.class || "").toLowerCase(),
    method: String(s.method || "").toLowerCase(),
  }));
}

// ---------------------------------------------------------------------------
// ABAP source parsing (comments, literals, chained statements)
// ---------------------------------------------------------------------------

/** Removes full-line (*) and inline (") comments, keeps string literals intact. */
function stripComments(source) {
  const out = [];
  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith("*")) { out.push(""); continue; }
    let res = "";
    let quote = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        res += c;
        if (c === quote) quote = null;
      } else if (c === "'" || c === "`" || c === "|") {
        quote = c;
        res += c;
      } else if (c === "\"") {
        break;
      } else {
        res += c;
      }
    }
    out.push(res);
  }
  return out.join("\n");
}

/** Splits code into statements by '.', expanding chained statements (A: b, c.). */
function splitStatements(code) {
  const statements = [];
  let current = "";
  let quote = null;
  const flush = () => {
    const stmt = current.replace(/\s+/g, " ").trim();
    current = "";
    if (stmt === "") return;
    const parts = splitTopLevel(stmt, ":");
    if (parts.length < 2) { statements.push(stmt); return; }
    const prefix = parts[0].trim();
    const rest = parts.slice(1).join(":");
    for (const item of splitTopLevel(rest, ",")) {
      const s = (prefix + " " + item.trim()).trim();
      if (s !== "") statements.push(s);
    }
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      current += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === "`" || c === "|") {
      quote = c;
      current += c;
    } else if (c === "." && (i + 1 >= code.length || /\s/.test(code[i + 1]))) {
      flush();
    } else {
      current += c;
    }
  }
  flush();
  return statements;
}

/** Splits by a separator outside of literals. */
function splitTopLevel(text, sep) {
  const parts = [];
  let current = "";
  let quote = null;
  for (const c of text) {
    if (quote) {
      current += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === "`" || c === "|") {
      quote = c;
      current += c;
    } else if (c === sep) {
      parts.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Parses local class definitions of one function group.
 * Returns Map<classNameLower, {name, forTesting, abstract, riskLevel, parent, tests[], fixtures:Set}>
 */
function parseClasses(statements) {
  const classes = new Map();
  let cur = null;
  for (const stmt of statements) {
    const up = stmt.toUpperCase();
    let m;
    if ((m = /^CLASS\s+(\S+)\s+DEFINITION\b(.*)$/.exec(up))) {
      const tail = m[2];
      if (/\bDEFERRED\b|\bLOAD\b/.test(tail)) { cur = null; continue; }
      const parent = /\bINHERITING FROM\s+(\S+)/.exec(tail);
      const risk = /\bRISK LEVEL\s+(\S+)/.exec(tail);
      cur = {
        name: m[1].toLowerCase(),
        forTesting: /\bFOR TESTING\b/.test(tail),
        abstract: /\bABSTRACT\b/.test(tail),
        riskLevel: risk ? risk[1] : "HARMLESS",
        parent: parent ? parent[1].toLowerCase() : null,
        tests: [],
        fixtures: new Set(),
      };
      classes.set(cur.name, cur);
      continue;
    }
    if (/^CLASS\s+\S+\s+IMPLEMENTATION\b/.test(up) || /^ENDCLASS\b/.test(up)) { cur = null; continue; }
    if (!cur) continue;
    if ((m = /^(CLASS-)?METHODS\s+(\S+)(.*)$/.exec(up))) {
      const name = m[2].toLowerCase();
      const isStatic = Boolean(m[1]);
      if (/\bFOR TESTING\b/.test(m[3]) && !isStatic) {
        cur.tests.push(name);
      } else if (!isStatic && (name === "setup" || name === "teardown")) {
        cur.fixtures.add(name);
      } else if (isStatic && (name === "class_setup" || name === "class_teardown")) {
        cur.fixtures.add(name);
      }
    }
  }
  return classes;
}

/** Test methods of a class including inherited ones (parent first). */
function collectTests(classes, cls) {
  const chain = [];
  const seen = new Set();
  for (let c = cls; c && !seen.has(c.name); c = c.parent ? classes.get(c.parent) : null) {
    seen.add(c.name);
    chain.unshift(c);
  }
  const tests = [];
  for (const c of chain) for (const t of c.tests) if (!tests.includes(t)) tests.push(t);
  return tests;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------
function discoverFugrs() {
  const projectDir = path.join(outputFolder, "project");
  const candidates = fs.readdirSync(inputFolder)
    .filter((f) => /\.fugr\.xml$/i.test(f))
    .map((f) => f.replace(/\.fugr\.xml$/i, "").toLowerCase());
  const selected = requested.length > 0 ? requested : candidates;
  const result = [];
  for (const fugr of selected) {
    if (!candidates.includes(fugr)) {
      console.log(`WARNING: function group ${fugr} not found in ${inputFolder}`);
      continue;
    }
    const sources = fs.readdirSync(inputFolder)
      .filter((f) => f.toLowerCase().startsWith(fugr + ".fugr.") && f.toLowerCase().endsWith(".abap"))
      .map((f) => stripComments(fs.readFileSync(path.join(inputFolder, f), "utf8")))
      .join("\n");
    if (!/\bFOR\s+TESTING\b/i.test(sources)) continue;
    const module = path.join(projectDir, fugr + ".fugr.mjs");
    if (!fs.existsSync(module)) {
      if (!quiet) console.log(`INFO: ${fugr} has FOR TESTING classes, but is excluded from transpilation (exclude_filter) - skipped`);
      continue;
    }
    result.push({ fugr, module, classes: parseClasses(splitStatements(sources)) });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------
async function describeError(err) {
  const val = (v) => (v && typeof v.get === "function" ? String(v.get()) : undefined);
  try {
    // open-abap cl_abap_unit_assert raises kernel_cx_assert (msg / expected / actual).
    const msg = val(err && err.msg);
    if (msg !== undefined) {
      const exp = val(err.expected);
      const act = val(err.actual);
      return msg + (exp || act ? ` (expected: "${exp ?? ""}", actual: "${act ?? ""}")` : "");
    }
    if (err && typeof err.get_text === "function") {
      const txt = await err.get_text();
      const s = txt && typeof txt.get === "function" ? txt.get() : String(txt);
      return `${err.constructor ? err.constructor.name : "ABAP exception"}: ${s}`;
    }
  } catch { /* fall through */ }
  if (err && err.stack) return err.stack.split("\n").slice(0, 4).join("\n");
  return String(err);
}

function isSkipped(fugr, cls, method) {
  return skipList.some((s) => s.object === fugr.toUpperCase() && s.class === cls && s.method === method);
}

async function callIfExists(obj, name) {
  if (obj && typeof obj[name] === "function") await obj[name]();
}

async function run() {
  loadConfig();
  const groups = discoverFugrs();
  const stats = { passed: 0, failed: 0, skipped: 0 };
  const failures = [];
  if (groups.length === 0) {
    console.log("FUGR tests: no transpiled function groups with FOR TESTING classes found");
    return stats;
  }
  await import(pathToFileURL(path.join(outputFolder, "init.mjs")).href);
  for (const g of groups) {
    await import(pathToFileURL(g.module).href);
    const fugrUp = g.fugr.toUpperCase();
    for (const cls of g.classes.values()) {
      if (!cls.forTesting || cls.abstract) continue;
      const tests = collectTests(g.classes, cls);
      if (tests.length === 0) continue;
      const key = `FUGR-${fugrUp}-${cls.name.toUpperCase()}`;
      const LocalClass = globalThis.abap.Classes[key];
      const prefixCls = `${fugrUp}: running ${cls.name}`;
      if (!LocalClass) {
        console.log(`${prefixCls}, FAIL: class ${key} not registered in transpiled output`);
        stats.failed += tests.length;
        failures.push(`${prefixCls} (class not found)`);
        continue;
      }
      const riskSkip = (skipCritical && cls.riskLevel === "CRITICAL") || (onlyCritical && cls.riskLevel !== "CRITICAL");
      try {
        if (!riskSkip) await callIfExists(LocalClass, "class_setup");
      } catch (err) {
        console.log(`${prefixCls}->class_setup, FAIL\n  ${await describeError(err)}`);
        stats.failed += tests.length;
        failures.push(`${prefixCls}->class_setup`);
        continue;
      }
      for (const method of tests) {
        const prefix = `${prefixCls}->${method}`;
        if (isSkipped(g.fugr, cls.name, method)) {
          console.log(`${prefix}, skipped due to configuration`);
          stats.skipped++;
          continue;
        }
        if (riskSkip) {
          console.log(`${prefix}, skipped due to risk level ${cls.riskLevel}`);
          stats.skipped++;
          continue;
        }
        let error = null;
        let test = null;
        try {
          test = await (new LocalClass()).constructor_();
          const inst = test.FRIENDS_ACCESS_INSTANCE || test;
          await callIfExists(inst, "setup");
          try {
            if (typeof inst[method] !== "function") throw new Error(`method ${method} not found in transpiled class`);
            await inst[method]();
          } finally {
            try {
              await callIfExists(inst, "teardown");
            } catch (tdErr) {
              if (!error) error = tdErr;
            }
          }
        } catch (err) {
          error = err;
        }
        if (error) {
          console.log(`${prefix}, FAIL\n  ${await describeError(error)}`);
          stats.failed++;
          failures.push(prefix);
        } else {
          console.log(`${prefix}, PASS`);
          stats.passed++;
        }
      }
      try {
        if (!riskSkip) await callIfExists(LocalClass, "class_teardown");
      } catch (err) {
        console.log(`${prefixCls}->class_teardown, FAIL\n  ${await describeError(err)}`);
        stats.failed++;
        failures.push(`${prefixCls}->class_teardown`);
      }
    }
  }
  console.log(`\nFUGR tests: ${stats.passed} passed, ${stats.failed} failed, ${stats.skipped} skipped`);
  if (failures.length > 0) {
    console.log("Failed:");
    for (const f of failures) console.log("  " + f);
  }
  return stats;
}

/**
 * Test discovery API for external runners (e.g. Neovim DAP single-unit runner).
 * Returns suites in the same shape as getData() of the generated output/index.mjs,
 * plus `module` (absolute path of the transpiled FUGR module) and `classKey`
 * (key in abap.Classes, available after the module has been imported).
 */
export function discoverSuites({ rootDir = process.cwd(), config = "abap_transpile.json", fugrs = [], verbose = false } = {}) {
  root = path.resolve(rootDir);
  configFile = config;
  quiet = !verbose;
  requested.length = 0;
  for (const f of fugrs) requested.push(String(f).toLowerCase());
  loadConfig();
  const suites = [];
  for (const g of discoverFugrs()) {
    const fugrUp = g.fugr.toUpperCase();
    for (const cls of g.classes.values()) {
      if (!cls.forTesting || cls.abstract) continue;
      const tests = collectTests(g.classes, cls);
      if (tests.length === 0) continue;
      suites.push({
        objectName: fugrUp,
        localClass: cls.name,
        classKey: `FUGR-${fugrUp}-${cls.name.toUpperCase()}`,
        module: g.module,
        riskLevel: cls.riskLevel,
        methods: tests.map((name) => ({ name, skip: isSkipped(g.fugr, cls.name, name) })),
      });
    }
  }
  return suites;
}

// Parser helpers are exported for self-tests; the runner starts only when executed directly.
export { stripComments, splitStatements, parseClasses, collectTests };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().then((stats) => {
    process.exitCode = stats.failed > 0 ? 1 : 0;
  }).catch((err) => {
    console.log(err);
    process.exitCode = 1;
  }).finally(() => {
    setTimeout(() => process.exit(), 2000).unref();
  });
}
