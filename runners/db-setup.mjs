import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SQLiteDatabaseClient } from "@abaplint/database-sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../local_fixtures");
const LEGACY_FIXTURES_DIR = path.resolve(__dirname, "../local_fixtures/dev_tables");

function parseNumericColumns(sqliteSchemas) {
  const numColsByTable = new Map();
  for (const ddl of sqliteSchemas || []) {
    const m = ddl.match(/^CREATE TABLE '([^']+)' \((.+)\);?$/i);
    if (!m) continue;
    const table = m[1].toLowerCase();
    const numCols = new Set();
    const body = m[2];
    const colRegex = /'([^']+)'\s+(INT|INTEGER|REAL|DECIMAL|NUMERIC)/gi;
    let cm;
    while ((cm = colRegex.exec(body)) !== null) {
      numCols.add(cm[1].toLowerCase());
    }
    numColsByTable.set(table, numCols);
  }
  return numColsByTable;
}

function sqlLiteral(val, isNumeric) {
  if (isNumeric) {
    const trimmed = val.trim();
    return trimmed === "" || Number.isNaN(Number(trimmed)) ? "0" : trimmed;
  }
  return `'${val.replace(/'/g, "''")}'`;
}

async function loadDevFixtures(db, sqliteSchemas) {
  let dir = FIXTURES_DIR;
  let files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".txt"))
    : [];
  if (files.length === 0 && fs.existsSync(LEGACY_FIXTURES_DIR)) {
    dir = LEGACY_FIXTURES_DIR;
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".txt"));
  }
  if (files.length === 0) return;

  const numColsByTable = parseNumericColumns(sqliteSchemas);

  await db.execute("BEGIN TRANSACTION;");
  try {
    for (const file of files) {
      const table = file.replace(/\.txt$/i, "").toLowerCase();
      if (!numColsByTable.has(table)) continue;

      const raw = fs.readFileSync(path.join(dir, file), "utf8").replace(/^\uFEFF/, "");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== "");
      if (lines.length < 2) continue;

      const headers = lines[0].split(";").map((h) => h.trim().toLowerCase());
      const numCols = numColsByTable.get(table);
      const colList = headers.map((h) => `'${h}'`).join(",");

      for (let i = 1; i < lines.length; i++) {
        const vals = lines[i].split(";");
        if (vals.length !== headers.length) continue;
        const sqlVals = vals.map((v, idx) => sqlLiteral(v, numCols.has(headers[idx]))).join(",");
        await db.execute(`INSERT OR REPLACE INTO '${table}' (${colList}) VALUES (${sqlVals});`);
      }
    }
    await db.execute("COMMIT;");
  } catch (err) {
    await db.execute("ROLLBACK;");
    throw err;
  }
}

/**
 * Initializes the in-memory SQLite DEFAULT database connection for open-abap,
 * creates all DDIC tables from .tabl.xml definitions, and seeds DEV fixtures
 * from local_fixtures/*.txt (semicolon-delimited; falls back to local_fixtures/dev_tables/*.txt).
 * Set ABAP_SQL_TRACE=1 to print executed ABAP Open SQL statements.
 */
export async function setup(abap, schemas, insert) {
  const trace = process.env.ABAP_SQL_TRACE === "1";
  const db = new SQLiteDatabaseClient({ trace });
  abap.context.databaseConnections["DEFAULT"] = db;
  await db.connect();
  await db.execute(schemas.sqlite);
  await db.execute(insert);
  await loadDevFixtures(db, schemas.sqlite);
}
