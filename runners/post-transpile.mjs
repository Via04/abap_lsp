import fs from "node:fs";
import path from "node:path";

// 1. Workaround for @abaplint/transpiler bug: ES class `if_fdt_types` has read-only
// Function.prototype.name, so `if_fdt_types.name = ...` throws TypeError in Node.
const fdtTarget = path.resolve("output/local_stubs/if_fdt_types.intf.mjs");
if (fs.existsSync(fdtTarget)) {
  const src = fs.readFileSync(fdtTarget, "utf8");
  const patched = src.replace(
    /if_fdt_types\.name = ([^;]+);/,
    'Object.defineProperty(if_fdt_types, "name", { value: $1, configurable: true });'
  );
  if (patched !== src) {
    fs.writeFileSync(fdtTarget, patched, "utf8");
  }
}

// 2. Workaround for @abaplint/transpiler bug: FREE MEMORY ID drops the interface prefix
// on interface constants (e.g. `abap.Classes['ZIF_...'].mc_...` instead of `.zif_...$mc_...`).
const projectDir = path.resolve("output/project");
if (fs.existsSync(projectDir)) {
  for (const file of fs.readdirSync(projectDir)) {
    if (!file.endsWith(".mjs")) continue;
    const p = path.join(projectDir, file);
    const src = fs.readFileSync(p, "utf8");
    const patched = src.replace(
      /freeMemory\(\{id:\s*abap\.Classes\['([A-Z0-9_]+)'\]\.([a-z0-9_]+)\.get\(\)/g,
      (m, cls, prop) => {
        const prefix = cls.toLowerCase() + "$";
        if (prop.startsWith(prefix)) return m;
        return `freeMemory({id: abap.Classes['${cls}'].${prefix}${prop}.get()`;
      }
    );
    if (patched !== src) {
      fs.writeFileSync(p, patched, "utf8");
    }
  }
}
