import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = dirname(fileURLToPath(import.meta.url));
const source = resolve(appDir, "..", "Stock list - Holds.html");
const template = join(appDir, "template.html");
const rollback = resolve(appDir, "..", "rollback", "Stock list - Holds.html");

if (!existsSync(template)) {
  if (!existsSync(source)) {
    throw new Error("Original Stock list - Holds.html is missing. Put it beside the stock-app-server folder or provide template.html.");
  }
  const contents = readFileSync(source, "utf8")
    .replace(
      /p1:"[^"]+",\s*p2:"[^"]+",\s*p3:"[^"]+",\s*p4:"[^"]+",\s*adminId:"[^"]+",\s*adminPass:"[^"]+"/,
      'p1:"", p2:"", p3:"", p4:"", adminId:"", adminPass:""'
    )
    .replaceAll("outgoing", "outward")
    .replaceAll("Outgoing", "Outward")
    .replaceAll("OUTGOING", "OUTWARD");
  writeFileSync(template, contents, { flag: "wx" });
}

if (!existsSync(rollback) && existsSync(source)) {
  mkdirSync(dirname(rollback), { recursive: true });
  copyFileSync(source, rollback);
}

console.log(`Template ready: ${template}`);
if (existsSync(rollback)) console.log(`Original rollback copy: ${rollback}`);
