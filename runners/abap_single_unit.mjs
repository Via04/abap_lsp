import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
let rootDir = process.cwd();
let forceSkipped = false;
const filters = [];

for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--root" && argv[i + 1]) {
    rootDir = path.resolve(argv[++i]);
  } else if (argv[i] === "--force") {
    forceSkipped = true;
  } else {
    filters.push(argv[i].toLowerCase());
  }
}

const outputDir = path.join(rootDir, "output");
const indexPath = path.join(outputDir, "index.mjs");
const initPath = path.join(outputDir, "init.mjs");

if (!fs.existsSync(indexPath) || !fs.existsSync(initPath)) {
  console.error(`open-abap output not found in ${outputDir}. Run "npm run transpile" first.`);
  process.exit(1);
}

await import(pathToFileURL(initPath).href);

if (globalThis.abap?.context && !globalThis.abap.context.databaseConnections["DEFAULT"]) {
  globalThis.abap.context.databaseConnections["DEFAULT"] = {
    async select() { return { rows: [] }; },
    async insert() { return { subrc: 0, dbcnt: 0 }; },
    async update() { return { subrc: 0, dbcnt: 0 }; },
    async delete() { return { subrc: 0, dbcnt: 0 }; },
    async modify() { return { subrc: 0, dbcnt: 0 }; },
    async commit() {},
    async rollback() {},
    async execute() { return { rows: [] }; },
  };
}

const indexSource = fs.readFileSync(indexPath, "utf8");
const getDataMatch = indexSource.match(/function getData\(\)\s*\{[\s\S]*?\n\}/);
if (!getDataMatch) {
  console.error(`Could not parse getData() from ${indexPath}`);
  process.exit(1);
}

const suites = new Function(`${getDataMatch[0]}; return getData();`)();

// Function group (FUGR) local test classes are not part of output/index.mjs
// (transpiler limitation). Discover them via run-fugr-tests.mjs: project copy
// first, then the co-located runner next to this script.
const fugrRunnerCandidates = [
  path.join(rootDir, "scripts", "run-fugr-tests.mjs"),
  path.join(__dirname, "run-fugr-tests.mjs"),
  "C:/dev/abap/reuse/templates/run-fugr-tests.mjs",
];
const fugrRunner = fugrRunnerCandidates.find((p) => fs.existsSync(p));
if (fugrRunner && fs.existsSync(path.join(rootDir, "abap_transpile.json"))) {
  try {
    const { discoverSuites } = await import(pathToFileURL(fugrRunner).href);
    if (typeof discoverSuites === "function") {
      suites.push(...discoverSuites({ rootDir }));
    }
  } catch (err) {
    console.error(`FUGR test discovery failed (${fugrRunner}): ${err.message}`);
  }
}

async function loadLocalClass(st) {
  if (st.classKey) {
    // FUGR suite: module registers its local classes in abap.Classes
    await import(pathToFileURL(st.module).href);
    const cls = globalThis.abap.Classes[st.classKey];
    if (!cls) throw new Error(`Class ${st.classKey} not registered in ${st.module}`);
    return cls;
  }
  const moduleUrl = pathToFileURL(path.resolve(outputDir, st.filename)).href;
  const imported = await import(moduleUrl);
  return imported[st.localClass];
}

function matchesFilter(st, m) {
  if (filters.length === 0) {
    return true;
  }
  const full = `${st.objectName}:${st.localClass}->${m.name}`.toLowerCase();
  return filters.some((f) => full.includes(f));
}

async function run() {
  let matched = 0;
  let executed = 0;

  for (const st of suites) {
    const selectedMethods = st.methods.filter((m) => matchesFilter(st, m));
    if (selectedMethods.length === 0) {
      continue;
    }

    const localClass = await loadLocalClass(st);
    if (localClass.class_setup) await localClass.class_setup();

    for (const m of selectedMethods) {
      matched++;
      const prefix = `${st.objectName}: running ${st.localClass}->${m.name}`;
      if (m.skip && !forceSkipped) {
        console.log(`${prefix}, skipped due to configuration (pass --force to run anyway)`);
        continue;
      }
      const test = await (new localClass()).constructor_();
      if (test.setup) await test.setup();
      if (test.FRIENDS_ACCESS_INSTANCE.setup) await test.FRIENDS_ACCESS_INSTANCE.setup();
      if (test.FRIENDS_ACCESS_INSTANCE.SUPER && test.FRIENDS_ACCESS_INSTANCE.SUPER.setup) {
        await test.FRIENDS_ACCESS_INSTANCE.SUPER.setup();
      }
      console.log(prefix);
      try {
        await test.FRIENDS_ACCESS_INSTANCE[m.name]();
        executed++;
      } finally {
        if (test.teardown) await test.teardown();
        if (test.FRIENDS_ACCESS_INSTANCE.teardown) await test.FRIENDS_ACCESS_INSTANCE.teardown();
        if (test.FRIENDS_ACCESS_INSTANCE.SUPER && test.FRIENDS_ACCESS_INSTANCE.SUPER.teardown) {
          await test.FRIENDS_ACCESS_INSTANCE.SUPER.teardown();
        }
      }
    }

    if (localClass.class_teardown) await localClass.class_teardown();
  }

  if (matched === 0) {
    console.error(`No ABAP Unit methods matched filter: ${filters.join(", ")}`);
    console.error("Available methods:");
    for (const st of suites) {
      for (const m of st.methods) {
        console.error(`  ${st.objectName}:${st.localClass}->${m.name}${m.skip ? " [skipped]" : ""}`);
      }
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Done: executed ${executed}/${matched} matched test(s).`);
}

run()
  .then(() => {
    if (process.exitCode == null) process.exitCode = 0;
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    setTimeout(() => process.exit(), 2000).unref();
  });
