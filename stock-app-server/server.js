import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import ExcelJS from "exceljs";

const appDir = dirname(fileURLToPath(import.meta.url));

function loadEnvFile() {
  const file = join(appDir, ".env");
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

loadEnvFile();

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const secureCookie = process.env.COOKIE_SECURE === "true";
const databaseSetting = process.env.DATABASE_PATH || "data/stock.sqlite";
const databasePath = databaseSetting === ":memory:" ? databaseSetting : resolve(appDir, databaseSetting);
if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });

const packagedTemplate = join(appDir, "template.html");
const templatePath = process.env.TEMPLATE_PATH
  ? resolve(appDir, process.env.TEMPLATE_PATH)
  : existsSync(packagedTemplate) ? packagedTemplate : resolve(appDir, "..", "Stock list - Holds.html");
const scopeNames = ["inward", "outward", "import", "export", "admin"];
const credentialEnv = {
  inward: "INWARD_PASSWORD",
  outward: "OUTWARD_PASSWORD",
  import: "IMPORT_PASSWORD",
  export: "EXPORT_PASSWORD",
  admin: "ADMIN_PASSWORD"
};
const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    login_id TEXT UNIQUE,
    login_salt TEXT,
    login_password_hash TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS company_state (
    company_id TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    FOREIGN KEY(company_id) REFERENCES companies(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS company_seeds (
    seed_key TEXT PRIMARY KEY,
    company_id TEXT NOT NULL,
    FOREIGN KEY(company_id) REFERENCES companies(id)
  );
  CREATE TABLE IF NOT EXISTS credentials (
    company_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    admin_id TEXT,
    PRIMARY KEY(company_id, scope),
    FOREIGN KEY(company_id) REFERENCES companies(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    scopes TEXT NOT NULL,
    company_id TEXT,
    expires_at INTEGER NOT NULL
  );
`);
const companyColumns = db.prepare("PRAGMA table_info(companies)").all();
if (!companyColumns.some(column => column.name === "login_id")) {
  db.exec("ALTER TABLE companies ADD COLUMN login_id TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS companies_login_id_unique ON companies(login_id)");
}
if (!companyColumns.some(column => column.name === "login_salt")) {
  db.exec("ALTER TABLE companies ADD COLUMN login_salt TEXT");
  db.exec("ALTER TABLE companies ADD COLUMN login_password_hash TEXT");
}
const defaultCompanyId = "main";
const defaultCompanyName = (process.env.COMPANY_NAME || "Stock Inventory").trim();
db.prepare("INSERT OR IGNORE INTO companies (id, name, created_at) VALUES (?, ?, ?)").run(
  defaultCompanyId,
  defaultCompanyName,
  Date.now()
);
const credentialColumns = db.prepare("PRAGMA table_info(credentials)").all();
if (!credentialColumns.some(column => column.name === "company_id")) {
  db.exec(`
    CREATE TABLE credentials_companywise (
      company_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      admin_id TEXT,
      PRIMARY KEY(company_id, scope),
      FOREIGN KEY(company_id) REFERENCES companies(id) ON DELETE CASCADE
    );
  `);
  db.exec("ALTER TABLE credentials RENAME TO credentials_legacy");
  db.exec("ALTER TABLE credentials_companywise RENAME TO credentials");
  for (const credential of db.prepare("SELECT scope, salt, password_hash, admin_id FROM credentials_legacy").all()) {
    db.prepare(
      "INSERT OR REPLACE INTO credentials (company_id, scope, salt, password_hash, admin_id) VALUES (?, ?, ?, ?, ?)"
    ).run(defaultCompanyId, credential.scope, credential.salt, credential.password_hash, credential.admin_id);
  }
  db.exec("DROP TABLE credentials_legacy");
}
const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all();
if (!sessionColumns.some(column => column.name === "company_id")) {
  db.exec(`
    CREATE TABLE sessions_companywise (
      token_hash TEXT PRIMARY KEY,
      scopes TEXT NOT NULL,
      company_id TEXT,
      expires_at INTEGER NOT NULL
    );
  `);
  db.exec("INSERT INTO sessions_companywise (token_hash, scopes, expires_at) SELECT token_hash, scopes, expires_at FROM sessions");
  db.exec("DROP TABLE sessions");
  db.exec("ALTER TABLE sessions_companywise RENAME TO sessions");
}
db.prepare("UPDATE sessions SET company_id = ? WHERE company_id IS NULL").run(defaultCompanyId);
db.prepare("INSERT OR IGNORE INTO companies (id, name, created_at) VALUES (?, ?, ?)").run(
  defaultCompanyId,
  defaultCompanyName,
  Date.now()
);
const legacyStateRow = db.prepare("SELECT json FROM app_state WHERE id = 1").get();
if (legacyStateRow) {
  db.prepare("INSERT OR IGNORE INTO company_state (company_id, json) VALUES (?, ?)").run(defaultCompanyId, legacyStateRow.json);
}

const oldOutwardCredential = db.prepare("SELECT scope FROM credentials WHERE company_id = ? AND scope = 'outgoing'").get(defaultCompanyId);
const newOutwardCredential = db.prepare("SELECT scope FROM credentials WHERE company_id = ? AND scope = 'outward'").get(defaultCompanyId);
if (oldOutwardCredential) {
  if (!newOutwardCredential) {
    db.prepare("UPDATE credentials SET scope = 'outward' WHERE company_id = ? AND scope = 'outgoing'").run(defaultCompanyId);
  } else {
    db.prepare("DELETE FROM credentials WHERE company_id = ? AND scope = 'outgoing'").run(defaultCompanyId);
  }
}
for (const session of db.prepare("SELECT token_hash, scopes FROM sessions").all()) {
  const scopes = JSON.parse(session.scopes);
  if (scopes.includes("outgoing")) {
    db.prepare("UPDATE sessions SET scopes = ? WHERE token_hash = ?")
      .run(JSON.stringify(scopes.map(scope => scope === "outgoing" ? "outward" : scope)), session.token_hash);
  }
}

function problem(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(password, salt, 64).toString("hex") };
}

function safeEqualHex(a, b) {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function seedCredentials() {
  const count = db.prepare("SELECT COUNT(*) AS count FROM credentials WHERE company_id = ?").get(defaultCompanyId).count;
  if (count) return;
  const adminId = process.env.ADMIN_ID?.trim();
  const missing = ["inward", "outward", "import", "export", "admin"]
    .filter(scope => !process.env[credentialEnv[scope]] || process.env[credentialEnv[scope]].length < 12);
  if (!adminId || adminId.length < 3 || missing.length) {
    throw new Error(
      "First startup requires ADMIN_ID and passwords of at least 12 characters for ADMIN_PASSWORD, " +
      "INWARD_PASSWORD, OUTWARD_PASSWORD, IMPORT_PASSWORD, and EXPORT_PASSWORD in stock-app-server/.env."
    );
  }
  const insert = db.prepare("INSERT INTO credentials (company_id, scope, salt, password_hash, admin_id) VALUES (?, ?, ?, ?, ?)");
  for (const scope of scopeNames) {
    const { salt, hash } = hashPassword(process.env[credentialEnv[scope]]);
    insert.run(defaultCompanyId, scope, salt, hash, scope === "admin" ? adminId.toLowerCase() : null);
  }
}

seedCredentials();

function seedMainCompanyLogin() {
  const saved = db.prepare("SELECT login_salt FROM companies WHERE id = ?").get(defaultCompanyId);
  if (saved?.login_salt) return;
  const loginId = process.env.COLOUR_COATED_LOGIN_ID?.trim();
  const loginPassword = process.env.COLOUR_COATED_PASSWORD;
  if (!loginId || typeof loginPassword !== "string" || loginPassword.length < 12) {
    throw new Error(
      "COLOUR_COATED_LOGIN_ID and COLOUR_COATED_PASSWORD must be configured with a password of at least 12 characters."
    );
  }
  const login = hashPassword(loginPassword);
  db.prepare(
    "UPDATE companies SET login_id = ?, login_salt = ?, login_password_hash = ? WHERE id = ?"
  ).run(loginId.toLowerCase(), login.salt, login.hash, defaultCompanyId);
}

seedMainCompanyLogin();

function seedTestCompany() {
  const name = process.env.TEST_COMPANY_NAME?.trim();
  if (!name) return;
  const loginId = process.env.TEST_COMPANY_LOGIN_ID?.trim();
  const loginPassword = process.env.TEST_COMPANY_PASSWORD;
  const passwords = {
    inward: process.env.TEST_COMPANY_INWARD_PASSWORD,
    outward: process.env.TEST_COMPANY_OUTWARD_PASSWORD,
    import: process.env.TEST_COMPANY_IMPORT_PASSWORD,
    export: process.env.TEST_COMPANY_EXPORT_PASSWORD
  };
  if (!loginId || typeof loginPassword !== "string" || loginPassword.length < 12 ||
      !["inward", "outward", "import", "export"].every(scope =>
        typeof passwords[scope] === "string" && passwords[scope].length >= 12
      )) {
    throw new Error(
      "TEST_COMPANY_NAME, TEST_COMPANY_LOGIN_ID, TEST_COMPANY_PASSWORD, and all TEST_COMPANY_* scope passwords must be configured."
    );
  }
  const seed = db.prepare("SELECT company_id FROM company_seeds WHERE seed_key = 'test-company'").get();
  let company = seed
    ? db.prepare("SELECT id, login_salt FROM companies WHERE id = ?").get(seed.company_id)
    : db.prepare("SELECT id, login_salt FROM companies WHERE name = ? COLLATE NOCASE").get(name);
  if (!company && !seed) {
    company = db.prepare("SELECT id, login_salt FROM companies WHERE lower(login_id) = ?")
      .get(loginId.toLowerCase());
  }
  const login = hashPassword(loginPassword);
  if (!company) {
    const companyId = randomBytes(12).toString("hex");
    db.prepare(
      "INSERT INTO companies (id, name, login_id, login_salt, login_password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      companyId, name, loginId.toLowerCase(), login.salt, login.hash, Date.now()
    );
    db.prepare("INSERT INTO company_state (company_id, json) VALUES (?, ?)").run(
      companyId,
      JSON.stringify({ company: name, products: [], inward: [], outward: [], holds: [], adjustments: [], recycleBin: [] })
    );
    company = { id: companyId };
  }
  db.prepare("INSERT OR IGNORE INTO company_seeds (seed_key, company_id) VALUES ('test-company', ?)")
    .run(company.id);
  if (!company.login_salt) {
    db.prepare(
      "UPDATE companies SET login_id = ?, login_salt = ?, login_password_hash = ? WHERE id = ?"
    ).run(loginId.toLowerCase(), login.salt, login.hash, company.id);
  }
  const insert = db.prepare(
    "INSERT OR IGNORE INTO credentials (company_id, scope, salt, password_hash, admin_id) VALUES (?, ?, ?, ?, ?)"
  );
  for (const scope of ["inward", "outward", "import", "export"]) {
    const { salt, hash } = hashPassword(passwords[scope]);
    insert.run(company.id, scope, salt, hash, null);
  }
}

seedTestCompany();

const initialState = {
  company: (process.env.COMPANY_NAME || "Stock Inventory").trim(),
  products: [],
  inward: [],
  outward: [],
  holds: [],
  adjustments: [],
  recycleBin: []
};
db.prepare("INSERT OR IGNORE INTO app_state (id, json) VALUES (1, ?)").run(JSON.stringify(initialState));
db.prepare("INSERT OR IGNORE INTO company_state (company_id, json) VALUES (?, ?)").run(defaultCompanyId, JSON.stringify(initialState));
function getState(companyId = defaultCompanyId) {
  const row = db.prepare("SELECT json FROM company_state WHERE company_id = ?").get(companyId);
  const state = JSON.parse(row?.json || db.prepare("SELECT json FROM app_state WHERE id = 1").get()?.json || JSON.stringify(initialState));
  let changed = false;
  if (!Array.isArray(state.outward) && Array.isArray(state.outgoing)) {
    state.outward = state.outgoing;
    delete state.outgoing;
    changed = true;
  }
  if (!Array.isArray(state.adjustments)) {
    state.adjustments = [];
    changed = true;
  }
  if (!Array.isArray(state.recycleBin)) {
    state.recycleBin = [];
    changed = true;
  }
  for (const product of state.products || []) {
    if (product.kind !== "sheets") continue;
    for (const line of product.lines || []) {
      if (line.unit !== "PCS") {
        line.unit = "PCS";
        changed = true;
      }
    }
  }
  if (changed) saveState(state, companyId);
  return state;
}

function saveState(state, companyId = defaultCompanyId) {
  db.prepare(
    "INSERT INTO company_state (company_id, json) VALUES (?, ?) ON CONFLICT(company_id) DO UPDATE SET json = excluded.json"
  ).run(companyId, JSON.stringify(state));
  if (companyId === defaultCompanyId) {
    db.prepare("UPDATE app_state SET json = ? WHERE id = 1").run(JSON.stringify(state));
  }
}

function cleanText(value, field, max = 240, required = false) {
  if (typeof value !== "string") throw problem(400, `${field} must be text.`);
  const result = value.trim();
  if (required && !result) throw problem(400, `${field} is required.`);
  if (result.length > max) throw problem(400, `${field} is too long.`);
  return result;
}

function quantity(value, field, allowZero = false) {
  const result = Number(value);
  if (!Number.isFinite(result) || (allowZero ? result < 0 : result <= 0)) {
    throw problem(400, `${field} must be a valid ${allowZero ? "non-negative" : "positive"} number.`);
  }
  return result;
}

function validDate(value) {
  const date = cleanText(value || new Date().toISOString().slice(0, 10), "Date", 10, true);
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw problem(400, "Date must use YYYY-MM-DD format.");
  }
  return date;
}

function normalizeLine(line) {
  if (!line || typeof line !== "object") throw problem(400, "Invalid stock line.");
  return {
    size: cleanText(String(line.size ?? ""), "Size", 100, true),
    qty: quantity(line.qty, "Quantity", true),
    price: cleanText(String(line.price ?? ""), "Price", 80),
    unit: cleanText(String(line.unit ?? ""), "Unit", 30)
  };
}

function normalizeProduct(product) {
  if (!product || typeof product !== "object") throw problem(400, "Invalid product.");
  const kind = cleanText(String(product.kind ?? ""), "Product kind", 20, true);
  if (!["coil", "misc", "sheets"].includes(kind)) throw problem(400, "Invalid product kind.");
  if (!Array.isArray(product.lines) || product.lines.length > 200) throw problem(400, "Invalid product stock lines.");
  const lines = product.lines.map(normalizeLine);
  if (kind === "sheets") lines.forEach(line => { line.unit = "PCS"; });
  const sizes = new Set();
  for (const line of lines) {
    const key = line.size.toLocaleLowerCase();
    if (sizes.has(key)) throw problem(400, `Duplicate size "${line.size}" in product.`);
    sizes.add(key);
  }
  return {
    id: cleanText(String(product.id ?? ""), "Product ID", 100, true),
    code: cleanText(String(product.code ?? ""), "Product code", 100, true),
    category: cleanText(String(product.category ?? ""), "Category", 100, true),
    thickness: cleanText(String(product.thickness ?? ""), "Thickness", 50),
    brand: cleanText(String(product.brand ?? ""), "Brand", 100),
    coating: cleanText(String(product.coating ?? ""), "Coating", 100),
    coatingDesc: cleanText(String(product.coatingDesc ?? ""), "Coating description", 160),
    colour: cleanText(String(product.colour ?? ""), "Colour", 100),
    status: product.status === "Inactive" ? "Inactive" : "Active",
    kind,
    miscDesc: cleanText(String(product.miscDesc ?? ""), "Description", 240),
    miscUnit: cleanText(String(product.miscUnit ?? ""), "Unit", 30),
    lines
  };
}

function activeHeld(state, productId, size) {
  return state.holds
    .filter(hold => hold.active !== false && hold.productId === productId && String(hold.size).toLowerCase() === String(size).toLowerCase())
    .reduce((sum, hold) => sum + Number(hold.qty || 0), 0);
}

function validateState(state) {
  const outwardRows = Array.isArray(state?.outward) ? state.outward : state?.outgoing;
  if (!state || typeof state !== "object" || !Array.isArray(state.products) ||
      !Array.isArray(state.inward) || !Array.isArray(outwardRows) || !Array.isArray(state.holds)) {
    throw problem(400, "Backup data is missing required inventory lists.");
  }
  const adjustmentRows = state.adjustments === undefined ? [] : state.adjustments;
  if (!Array.isArray(adjustmentRows)) throw problem(400, "Backup has invalid stock adjustments.");
  const recycleRows = state.recycleBin === undefined ? [] : state.recycleBin;
  if (!Array.isArray(recycleRows)) throw problem(400, "Backup has an invalid recycle bin.");
  if (state.products.length > 100000 || state.inward.length > 500000 ||
      outwardRows.length > 500000 || state.holds.length > 500000 ||
      adjustmentRows.length > 500000 || recycleRows.length > 100000) {
    throw problem(400, "Backup contains too many records.");
  }
  const products = state.products.map(normalizeProduct);
  const ids = new Set();
  const codes = new Set();
  for (const product of products) {
    const id = product.id.toLowerCase();
    const code = product.code.toLocaleLowerCase();
    if (ids.has(id)) throw problem(400, "Backup has duplicate product IDs.");
    if (codes.has(code)) throw problem(400, `Backup has duplicate product code "${product.code}".`);
    ids.add(id);
    codes.add(code);
  }
  const recycleBin = recycleRows.map(entry => {
    if (!entry || typeof entry !== "object" || !entry.product || typeof entry.product !== "object") {
      throw problem(400, "Backup contains an invalid recycle-bin entry.");
    }
    const deletedAt = Number(entry.deletedAt);
    const productIndex = Number(entry.productIndex);
    if (!Number.isSafeInteger(deletedAt) || deletedAt <= 0 ||
        !Number.isSafeInteger(productIndex) || productIndex < 0) {
      throw problem(400, "Backup contains invalid recycle-bin metadata.");
    }
    return {
      id: cleanText(String(entry.id ?? ""), "Recycle-bin entry ID", 100, true),
      deletedAt,
      productIndex,
      product: normalizeProduct(entry.product)
    };
  });
  const recycleIds = new Set();
  for (const entry of recycleBin) {
    const id = entry.id.toLowerCase();
    if (recycleIds.has(id)) throw problem(400, "Backup has duplicate recycle-bin entry IDs.");
    recycleIds.add(id);
  }
  const holds = state.holds.map(hold => {
    if (!hold || typeof hold !== "object") throw problem(400, "Invalid hold record.");
    const normalized = {
      id: cleanText(String(hold.id ?? ""), "Hold ID", 100, true),
      productId: cleanText(String(hold.productId ?? ""), "Hold product", 100, true),
      code: cleanText(String(hold.code ?? ""), "Hold code", 100),
      size: cleanText(String(hold.size ?? ""), "Hold size", 100, true),
      qty: quantity(hold.qty, "Hold quantity"),
      salesperson: cleanText(String(hold.salesperson ?? ""), "Salesperson", 120),
      customer: cleanText(String(hold.customer ?? ""), "Customer", 160),
      date: validDate(hold.date),
      active: hold.active !== false
    };
    if (hold.releasedDate) normalized.releasedDate = validDate(hold.releasedDate);
    if (hold.soldDate) normalized.soldDate = validDate(hold.soldDate);
    if (hold.soldBy) normalized.soldBy = cleanText(String(hold.soldBy), "Employee name", 120, true);
    if (hold.saleId) normalized.saleId = cleanText(String(hold.saleId), "Sale ID", 100, true);
    return normalized;
  });
  for (const hold of holds.filter(item => item.active)) {
    const product = products.find(item => item.id === hold.productId);
    const line = product?.lines.find(item => item.size.toLowerCase() === hold.size.toLowerCase());
    if (!line || activeHeld({ holds }, hold.productId, hold.size) > line.qty) {
      throw problem(400, "Backup has an active hold with no matching stock or with too much quantity.");
    }
  }
  const transactions = (items, kind) => items.map(item => {
    if (!item || typeof item !== "object") throw problem(400, `Invalid ${kind} transaction.`);
    return {
      ...item,
      date: validDate(item.date),
      code: cleanText(String(item.code ?? ""), "Transaction product code", 100, true),
      size: cleanText(String(item.size ?? ""), "Transaction size", 100, true),
      qty: quantity(item.qty, "Transaction quantity"),
      employeeName: cleanText(String(item.employeeName ?? ""), "Employee name", 120)
    };
  });
  const adjustments = adjustmentRows.map(item => {
    if (!item || typeof item !== "object") throw problem(400, "Invalid stock adjustment.");
    const qty = Number(item.qty);
    if (!Number.isFinite(qty) || qty === 0) throw problem(400, "Adjustment quantity must be a non-zero number.");
    return {
      ...item,
      id: cleanText(String(item.id ?? ""), "Adjustment ID", 100, true),
      productId: cleanText(String(item.productId ?? ""), "Adjustment product", 100, true),
      code: cleanText(String(item.code ?? ""), "Adjustment product code", 100, true),
      category: cleanText(String(item.category ?? ""), "Adjustment category", 100, true),
      name: cleanText(String(item.name ?? ""), "Adjustment product name", 300),
      size: cleanText(String(item.size ?? ""), "Adjustment size", 100, true),
      unit: cleanText(String(item.unit ?? ""), "Adjustment unit", 30),
      date: validDate(item.date),
      qty
    };
  });
  return {
    company: cleanText(String(state.company ?? "Stock Inventory"), "Company name", 160, true),
    products,
    inward: transactions(state.inward, "inward"),
    outward: transactions(outwardRows, "outward"),
    holds,
    adjustments,
    recycleBin
  };
}

function cookieToken(request) {
  const cookies = request.headers.cookie || "";
  const match = cookies.match(/(?:^|;\s*)stock_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function getSession(request) {
  const token = cookieToken(request);
  if (!token) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const row = db.prepare("SELECT scopes, company_id, expires_at FROM sessions WHERE token_hash = ?").get(tokenHash);
  if (!row || row.expires_at < Date.now()) {
    if (row) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return { tokenHash, scopes: JSON.parse(row.scopes), companyId: row.company_id || defaultCompanyId };
}

function setSessionCookie(response, token) {
  const parts = [`stock_session=${encodeURIComponent(token)}`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=28800"];
  if (secureCookie) parts.push("Secure");
  response.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(response) {
  const parts = ["stock_session=", "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (secureCookie) parts.push("Secure");
  response.setHeader("Set-Cookie", parts.join("; "));
}

function can(session, scope) {
  return session.scopes.includes("admin") || session.scopes.includes(scope);
}

function requireSession(request) {
  const session = getSession(request);
  if (!session) throw problem(401, "Please sign in again.");
  return session;
}

function requireScope(session, scope) {
  if (!can(session, scope)) throw problem(403, `This action requires ${scope} access.`);
}

function isMainAdmin(session) {
  return session?.scopes.includes("admin") && session.companyId === defaultCompanyId;
}

function scopedCompanyId(session, requestedCompanyId) {
  if (isMainAdmin(session) && typeof requestedCompanyId === "string" && requestedCompanyId.trim()) {
    return requestedCompanyId.trim();
  }
  return session.companyId || defaultCompanyId;
}

function publicState(state, session) {
  const outward = can(session, "outward");
  const inward = can(session, "inward");
  const canSeeHoldDetails = outward || inward;
  return {
    company: state.company,
    products: state.products,
    inward: inward ? state.inward : [],
    outward: outward ? state.outward : [],
    holds: canSeeHoldDetails
      ? state.holds
      : state.holds.map(({ id, productId, size, qty, date, active }) => ({ id, productId, size, qty, date, active }))
  };
}

function inventoryReport(state) {
  const movement = new Map();
  for (const [kind, rows] of [
    ["inward", state.inward],
    ["outward", state.outward],
    ["adjustments", state.adjustments || []]
  ]) {
    for (const row of rows) {
      const codeSizeKey = `code:${row.code.toLocaleLowerCase()}|${row.size.toLocaleLowerCase()}`;
      const key = row.productId
        ? `product:${row.productId}|${row.size.toLocaleLowerCase()}`
        : codeSizeKey;
      const totals = movement.get(key) || { inwardQty: 0, outwardQty: 0, adjustmentQty: 0 };
      const field = kind === "inward" ? "inwardQty" : kind === "outward" ? "outwardQty" : "adjustmentQty";
      totals[field] += Number(row.qty);
      movement.set(key, totals);
    }
  }
  const itemsByKey = new Map();
  for (const product of state.products) {
    for (const line of product.lines) {
      const sizeKey = line.size.toLocaleLowerCase();
      const key = `product:${product.id}|${sizeKey}`;
      itemsByKey.set(key, {
        productId: product.id,
        category: product.category,
        code: product.code,
        productName: product.kind === "misc"
          ? product.miscDesc
          : [product.thickness, product.brand, product.coating, product.colour].filter(Boolean).join(" · "),
        size: line.size,
        unit: line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS"),
        currentQty: Number(line.qty)
      });
    }
  }
  const items = [...itemsByKey.entries()].map(([key, item]) => {
    const sizeKey = item.size.toLocaleLowerCase();
    const totals = movement.get(key) || { inwardQty: 0, outwardQty: 0, adjustmentQty: 0 };
    const legacy = movement.get(`code:${item.code.toLocaleLowerCase()}|${sizeKey}`);
    const inwardQty = totals.inwardQty + (legacy?.inwardQty || 0);
    const outwardQty = totals.outwardQty + (legacy?.outwardQty || 0);
    const adjustmentQty = totals.adjustmentQty + (legacy?.adjustmentQty || 0);
    return {
      ...item,
      openingQty: item.currentQty + outwardQty - inwardQty - adjustmentQty,
      inwardQty,
      outwardQty,
      adjustmentQty
    };
  });
  items.sort((a, b) => a.category.localeCompare(b.category) || a.code.localeCompare(b.code) || a.size.localeCompare(b.size));
  return { items };
}

function transaction(mutator, companyId = defaultCompanyId) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const state = getState(companyId);
    const result = mutator(state);
    saveState(state, companyId);
    db.exec("COMMIT");
    return { state, result };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function findLine(state, productId, size) {
  const product = state.products.find(item => item.id === productId);
  if (!product) throw problem(404, "Selected product no longer exists. Refresh inventory and choose the product again.");
  const line = product.lines.find(item => item.size.toLowerCase() === String(size).toLowerCase());
  if (!line) throw problem(404, "Stock size not found.");
  return { product, line };
}

function sameProductDetails(a, b) {
  const keys = ["id", "code", "category", "thickness", "brand", "coating", "coatingDesc", "colour", "status", "kind", "miscDesc", "miscUnit"];
  return keys.every(key => a[key] === b[key]);
}

function recordAdjustment(state, product, line, qty) {
  if (qty === 0) return;
  state.adjustments.unshift({
    id: randomBytes(16).toString("hex"),
    productId: product.id,
    code: product.code,
    category: product.category,
    name: product.kind === "misc"
      ? product.miscDesc
      : [product.thickness, product.brand, product.coating, product.colour].filter(Boolean).join(" · "),
    size: line.size,
    unit: line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS"),
    date: new Date().toISOString().slice(0, 10),
    qty
  });
}

const recycleRetentionMs = 30 * 24 * 60 * 60 * 1000;

function purgeExpiredRecycleBin(companyId) {
  const companies = companyId
    ? [{ id: companyId }]
    : db.prepare("SELECT id FROM companies").all();
  const now = Date.now();
  for (const company of companies) {
    const state = getState(company.id);
    if (!Array.isArray(state.recycleBin)) continue;
    if (!state.recycleBin.some(entry => Number(entry.deletedAt) + recycleRetentionMs <= now)) continue;
    transaction(current => {
      current.recycleBin = current.recycleBin.filter(
        entry => Number(entry.deletedAt) + recycleRetentionMs > now
      );
    }, company.id);
  }
}

function restoreRecycleEntry(state, recycleId) {
  const index = state.recycleBin.findIndex(entry => entry.id === recycleId);
  if (index < 0) throw problem(404, "Recycle-bin entry not found or its 30-day recovery window expired.");
  const entry = state.recycleBin[index];
  if (state.products.some(product =>
    product.id.toLowerCase() === entry.product.id.toLowerCase() ||
    product.code.toLocaleLowerCase() === entry.product.code.toLocaleLowerCase()
  )) {
    throw problem(409, "A product with this ID or code already exists. Resolve the duplicate before restoring.");
  }
  const insertAt = Math.min(entry.productIndex, state.products.length);
  state.products.splice(insertAt, 0, entry.product);
  for (const line of entry.product.lines) recordAdjustment(state, entry.product, line, Number(line.qty));
  state.recycleBin.splice(index, 1);
  return { message: "Inventory entry restored to its company." };
}

function permanentlyDeleteRecycleEntry(state, recycleId) {
  const index = state.recycleBin.findIndex(entry => entry.id === recycleId);
  if (index < 0) throw problem(404, "Recycle-bin entry not found or its 30-day recovery window expired.");
  state.recycleBin.splice(index, 1);
  return { message: "Recovery copy permanently deleted. Transaction history is retained." };
}

function applyAction(state, action, data) {
  if (!data || typeof data !== "object") throw problem(400, "Action data is required.");
  if (action === "product-save") {
    const product = normalizeProduct(data.product);
    const existing = state.products.find(item => item.id === product.id);
    const duplicate = state.products.find(item => item.code.toLowerCase() === product.code.toLowerCase() && item.id !== product.id);
    if (duplicate) throw problem(409, "That product code is already in use.");
    for (const hold of state.holds.filter(item => item.active !== false && item.productId === product.id)) {
      const line = product.lines.find(item => item.size.toLowerCase() === String(hold.size).toLowerCase());
      if (!line || activeHeld(state, product.id, hold.size) > line.qty) {
        throw problem(409, "Cannot remove or reduce stock below an active hold.");
      }
    }
    if (existing) {
      for (const line of product.lines) {
        const previous = existing.lines.find(item => item.size.toLowerCase() === line.size.toLowerCase());
        recordAdjustment(state, product, line, line.qty - Number(previous?.qty || 0));
      }
      for (const line of existing.lines) {
        if (!product.lines.some(item => item.size.toLowerCase() === line.size.toLowerCase())) {
          recordAdjustment(state, existing, line, -Number(line.qty));
        }
      }
      state.products = state.products.map(item => item.id === product.id ? product : item);
    }
    else state.products.push(product);
    return { message: "Product saved." };
  }
  if (action === "product-delete") {
    const product = state.products.find(item => item.id === data.id);
    if (!product) throw problem(404, "Product not found.");
    if (state.holds.some(item => item.productId === product.id && item.active !== false)) {
      throw problem(409, "Release active holds before deleting this product.");
    }
    for (const line of product.lines) recordAdjustment(state, product, line, -Number(line.qty));
    const productIndex = state.products.findIndex(item => item.id === product.id);
    state.products = state.products.filter(item => item.id !== product.id);
    state.recycleBin = Array.isArray(state.recycleBin) ? state.recycleBin : [];
    state.recycleBin.unshift({
      id: randomBytes(16).toString("hex"),
      deletedAt: Date.now(),
      productIndex,
      product
    });
    return { message: "Product moved to Recycle Bin. It can be recovered for 30 days." };
  }
  if (action === "inward") {
    const { product, line } = findLine(state, data.productId, data.size);
    const qty = quantity(data.qty, "Received quantity");
    line.qty += qty;
    state.inward.unshift({
      id: randomBytes(16).toString("hex"),
      productId: product.id,
      date: validDate(data.date),
      code: product.code,
      name: data.name ? cleanText(String(data.name), "Product name", 300) : product.code,
      size: line.size,
      qty
    });
    return { message: "Inward recorded." };
  }
  if (action === "outward") {
    const customer = cleanText(String(data.customer ?? ""), "Customer name", 160, true);
    const phone = cleanText(String(data.phone ?? ""), "Phone number", 50, true);
    const employeeName = cleanText(String(data.employeeName ?? ""), "Employee name", 120, true);
    const items = Array.isArray(data.items) ? data.items : [data];
    if (!items.length || items.length > 100) throw problem(400, "A sale must contain between 1 and 100 items.");
    const saleItems = items.map(item => {
      const { product, line } = findLine(state, item.productId, item.size);
      return {
        product,
        line,
        qty: quantity(item.qty, "Sale quantity"),
        name: cleanText(String(item.name ?? product.code), "Product name", 300)
      };
    });
    const totals = new Map();
    for (const item of saleItems) {
      const key = JSON.stringify([item.product.id, item.line.size.toLowerCase()]);
      totals.set(key, (totals.get(key) || 0) + item.qty);
    }
    for (const [key, total] of totals) {
      const [productId, size] = JSON.parse(key);
      const { product, line } = findLine(state, productId, size);
      const available = line.qty - activeHeld(state, product.id, line.size);
      if (total > available) {
        throw problem(409, `Sale quantity exceeds available stock for ${product.code} (${available}).`);
      }
    }
    const saleId = randomBytes(16).toString("hex");
    const date = validDate(data.date);
    const records = saleItems.map(({ product, line, qty, name }) => {
      line.qty -= qty;
      return {
        id: randomBytes(16).toString("hex"),
        productId: product.id,
        saleId,
        date,
        customer,
        phone,
        employeeName,
        code: product.code,
        name,
        size: line.size,
        qty
      };
    });
    state.outward.unshift(...records);
    return { message: `Sale with ${saleItems.length} item(s) recorded.` };
  }
  if (action === "hold-add") {
    const { product, line } = findLine(state, data.productId, data.size);
    const qty = quantity(data.qty, "Hold quantity");
    const available = line.qty - activeHeld(state, product.id, line.size);
    if (qty > available) throw problem(409, `Hold quantity exceeds available stock (${available}).`);
    state.holds.unshift({
      id: randomBytes(16).toString("hex"),
      productId: product.id,
      code: product.code,
      size: line.size,
      qty,
      salesperson: cleanText(String(data.salesperson ?? ""), "Salesperson", 120, true),
      customer: cleanText(String(data.customer ?? ""), "Customer", 160, true),
      date: validDate(data.date),
      active: true
    });
    return { message: "Hold saved." };
  }
  if (action === "hold-sell") {
    const hold = state.holds.find(item => item.id === data.id && item.active !== false);
    if (!hold) throw problem(404, "Active hold not found.");
    const employeeName = cleanText(String(data.employeeName ?? ""), "Employee name", 120, true);
    const phone = cleanText(String(data.phone ?? ""), "Phone number", 50);
    const { product, line } = findLine(state, hold.productId, hold.size);
    const qty = quantity(hold.qty, "Hold quantity");
    if (line.qty < qty) throw problem(409, "Held quantity is no longer available in stock.");
    const date = validDate(data.date);
    const saleId = randomBytes(16).toString("hex");
    line.qty -= qty;
    hold.active = false;
    hold.soldDate = date;
    hold.soldBy = employeeName;
    hold.saleId = saleId;
    state.outward.unshift({
      id: randomBytes(16).toString("hex"),
      productId: product.id,
      saleId,
      date,
      customer: hold.customer,
      phone,
      employeeName,
      code: product.code,
      name: product.kind === "misc" ? product.miscDesc : product.code,
      size: line.size,
      qty
    });
    return { message: `Held stock sold: ${qty}.` };
  }
  if (action === "hold-release") {
    const hold = state.holds.find(item => item.id === data.id && item.active !== false);
    if (!hold) throw problem(404, "Active hold not found.");
    hold.active = false;
    hold.releasedDate = validDate(data.date);
    return { message: "Hold released." };
  }
  if (action === "import") {
    if (!Array.isArray(data.products) || data.products.length > 100000) throw problem(400, "Invalid import data.");
    let imported = 0;
    let skipped = 0;
    for (const incomingValue of data.products) {
      const incoming = normalizeProduct(incomingValue);
      let existing = state.products.find(item => item.code.toLowerCase() === incoming.code.toLowerCase());
      if (!existing) {
        state.products.push(incoming);
        imported += incoming.lines.length;
        for (const line of incoming.lines) {
          if (line.qty > 0) state.inward.unshift({
            id: randomBytes(16).toString("hex"),
            productId: incoming.id,
            date: new Date().toISOString().slice(0, 10),
            code: incoming.code,
            name: incoming.code,
            size: line.size,
            qty: line.qty
          });
        }
        continue;
      }
      if (existing.category.toLowerCase() !== incoming.category.toLowerCase() ||
          !sameProductDetails(existing, { ...incoming, id: existing.id, status: existing.status })) {
        throw problem(409, `Import row for "${incoming.code}" changes product details; import only adds stock.`);
      }
      for (const incomingLine of incoming.lines) {
        const line = existing.lines.find(item => item.size.toLowerCase() === incomingLine.size.toLowerCase());
        if (!line) {
          existing.lines.push(incomingLine);
          imported++;
          if (incomingLine.qty > 0) state.inward.unshift({
            id: randomBytes(16).toString("hex"),
            productId: existing.id,
            date: new Date().toISOString().slice(0, 10),
            code: existing.code,
            name: existing.code,
            size: incomingLine.size,
            qty: incomingLine.qty
          });
        } else {
          if (incomingLine.qty < line.qty) throw problem(409, `Import cannot reduce existing stock for "${incoming.code}".`);
          const receivedQty = incomingLine.qty - line.qty;
          if (receivedQty > 0) {
            imported++;
            state.inward.unshift({
              id: randomBytes(16).toString("hex"),
              productId: existing.id,
              date: new Date().toISOString().slice(0, 10),
              code: existing.code,
              name: existing.code,
              size: line.size,
              qty: receivedQty
            });
          }
          line.qty += receivedQty;
          if (incomingLine.unit && line.unit && incomingLine.unit !== line.unit) {
            throw problem(409, `Unit mismatch for "${incoming.code}" size "${incomingLine.size}".`);
          }
          if (incomingLine.unit) line.unit = incomingLine.unit;
        }
      }
    }
    return { message: `Imported ${imported} stock line(s).`, imported, skipped };
  }
  if (action === "company") {
    state.company = cleanText(String(data.company ?? ""), "Company name", 160, true);
    return { message: "Company name updated." };
  }
  if (action === "restore") {
    const restored = validateState(data.backup);
    return { message: "Backup restored.", state: restored };
  }
  throw problem(404, "Unknown action.");
}

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function exportCsv(state, query) {
  const category = (query.get("category") || "").toLowerCase();
  const brand = (query.get("brand") || "").toLowerCase();
  const code = (query.get("code") || "").toLowerCase();
  const thickness = (query.get("thickness") || "").toLowerCase();
  const colour = (query.get("colour") || "").toLowerCase();
  const search = (query.get("search") || "").toLowerCase();
  const all = query.get("all") === "true";
  const products = state.products.filter(product => all ||
    (!category || product.category.toLowerCase() === category) &&
    (!brand || product.brand.toLowerCase().includes(brand)) &&
    (!code || product.code.toLowerCase().includes(code)) &&
    (!thickness || product.thickness.toLowerCase().includes(thickness)) &&
    (!colour || product.colour.toLowerCase().includes(colour)) &&
    (!search || `${product.code} ${product.category} ${product.brand} ${product.colour} ${product.thickness}`.toLowerCase().includes(search)));
  const rows = [["Code", "Category", "Thickness", "Brand", "Coating", "Colour", "Size", "Quantity", "Unit", "Description"]];
  for (const product of products) {
    for (const line of product.lines) {
      rows.push([
        product.code, product.category, product.thickness, product.brand, product.coating,
        product.colour, line.size, line.qty, line.unit || (product.kind === "coil" ? "KG" : "PCS"),
        product.miscDesc || ""
      ]);
    }
  }
  return rows.map(row => row.map(csvCell).join(",")).join("\r\n");
}

function readRequestBody(request, limit = 8 * 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(problem(413, "Request is too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(problem(400, "Request body must be valid JSON."));
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

const loginAttempts = new Map();
function allowLogin(request) {
  const ip = request.socket.remoteAddress || "unknown";
  const now = Date.now();
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.until > now && attempt.count >= 10) throw problem(429, "Too many sign-in attempts. Try again in 10 minutes.");
  if (!attempt || attempt.until < now) loginAttempts.set(ip, { count: 1, until: now + 10 * 60 * 1000 });
  else attempt.count++;
}

function verifyCredentials(scope, password, adminId, companyId = defaultCompanyId) {
  if (!scopeNames.includes(scope) || typeof password !== "string") return false;
  const saved = db.prepare(
    "SELECT salt, password_hash, admin_id FROM credentials WHERE company_id = ? AND scope = ?"
  ).get(companyId, scope);
  if (!saved) return false;
  if (scope === "admin" && String(adminId || "").trim().toLowerCase() !== saved.admin_id) return false;
  const candidate = hashPassword(password, saved.salt).hash;
  return safeEqualHex(candidate, saved.password_hash);
}

function createSession(request, response, scope, companyId = defaultCompanyId, mergeScopes = false) {
  const previous = getSession(request);
  const canMerge = mergeScopes && previous && previous.companyId === companyId;
  const scopes = new Set(canMerge ? previous.scopes : []);
  scopes.add(scope);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  db.prepare(
    "INSERT INTO sessions (token_hash, scopes, company_id, expires_at) VALUES (?, ?, ?, ?)"
  ).run(tokenHash, JSON.stringify([...scopes]), companyId, expiresAt);
  if (previous) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(previous.tokenHash);
  setSessionCookie(response, token);
  return [...scopes];
}

function updateCredential(scope, password, adminId, companyId = defaultCompanyId) {
  if (!scopeNames.includes(scope)) throw problem(400, "Unknown access group.");
  if (typeof password !== "string" || password.length < 12) throw problem(400, "Passwords must contain at least 12 characters.");
  const current = db.prepare("SELECT admin_id FROM credentials WHERE company_id = ? AND scope = ?").get(companyId, scope);
  const id = scope === "admin" ? cleanText(String(adminId ?? current.admin_id), "Admin ID", 100, true).toLowerCase() : null;
  const { salt, hash } = hashPassword(password);
  db.prepare(
    "UPDATE credentials SET salt = ?, password_hash = ?, admin_id = ? WHERE company_id = ? AND scope = ?"
  ).run(salt, hash, id, companyId, scope);
}

const mimeTypes = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

function transformedHtml() {
  let html = readFileSync(templatePath, "utf8");
  const companyName = (process.env.COMPANY_NAME || "Stock Inventory").trim();
  const safeCompanyName = companyName.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[character]);
  html = html.replace(
    /p1:"[^"]+",\s*p2:"[^"]+",\s*p3:"[^"]+",\s*p4:"[^"]+",\s*adminId:"[^"]+",\s*adminPass:"[^"]+"/,
    'p1:"", p2:"", p3:"", p4:"", adminId:"", adminPass:""'
  );
  html = html.replaceAll("outgoing", "outward").replaceAll("Outgoing", "Outward").replaceAll("OUTGOING", "OUTWARD");
  html = html.replaceAll("localStorage.getItem(k)", "sessionStorage.getItem(k)");
  html = html.replaceAll("localStorage.setItem(k,JSON.stringify(v))", "sessionStorage.setItem(k,JSON.stringify(v))");
  html = html.replace("Offline stock management · Local browser test", "Server-backed stock management");
  html = html.replace("Single PC · Local data", "Shared server database");
  html = html.replace("<title>ROOFTOUGH Stock List</title>", `<title>${safeCompanyName} Stock List</title>`);
  html = html.replace('alt="ROOFTOUGH logo"', `alt="${safeCompanyName} logo"`);
  html = html.replace('id="appTitle">ROOFTOUGH STOCK LIST', `id="appTitle">${safeCompanyName} STOCK LIST`);
  html = html.replace("ROOFTOUGH Stock List · Offline browser prototype · Data stays in this browser on this PC", `${safeCompanyName} · Stock list · Server-backed data`);
  html = html.replace(/\ninit\(\);\s*\n<\/script>/, '\nwindow.__legacyInit = init;\n</script>\n<script src="/app.js"></script>');
  return html;
}

async function handle(request, response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "same-origin");
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const method = request.method || "GET";

  if (method === "POST" && url.pathname.startsWith("/api/")) {
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== request.headers.host) throw problem(403, "Cross-site request rejected.");
  }

  if (method === "GET" && url.pathname === "/") {
    const html = transformedHtml();
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(html);
    return;
  }
  if (method === "GET" && url.pathname === "/app.js") {
    const content = readFileSync(join(appDir, "public", "app.js"));
    response.writeHead(200, { "Content-Type": mimeTypes[".js"], "Cache-Control": "no-cache" });
    response.end(content);
    return;
  }
  if (method === "GET" && url.pathname === "/favicon.ico") {
    response.writeHead(204);
    response.end();
    return;
  }
  if (method === "GET" && url.pathname === "/api/session") {
    const session = getSession(request);
    if (!session) return sendJson(response, 200, { authenticated: false, scopes: [], companyId: null });
    return sendJson(response, 200, { authenticated: true, scopes: session.scopes, companyId: session.companyId });
  }
  if (method === "GET" && url.pathname === "/api/companies") {
    const companies = db.prepare("SELECT id, name FROM companies ORDER BY created_at, name").all();
    return sendJson(response, 200, { companies });
  }
  if (method === "POST" && (url.pathname === "/api/login" || url.pathname === "/api/unlock")) {
    allowLogin(request);
    const body = await readRequestBody(request, 32 * 1024);
    const activeSession = url.pathname === "/api/unlock" ? requireSession(request) : null;
    if (url.pathname === "/api/login" && !body.scope) {
      const loginId = typeof body.companyId === "string" ? body.companyId.trim().toLowerCase() : "";
      if (!loginId) throw problem(401, "Company login ID is required.");
      const parentId = process.env.ADMIN_ID?.trim().toLowerCase();
      const parentPassword = process.env.ADMIN_PASSWORD;
      if (loginId === parentId && typeof parentPassword === "string" && body.password === parentPassword) {
        loginAttempts.delete(request.socket.remoteAddress || "unknown");
        const scopes = createSession(request, response, "admin", defaultCompanyId);
        return sendJson(response, 200, { scopes, companyId: defaultCompanyId, role: "parent-admin" });
      }
      const company = db.prepare("SELECT id, login_salt, login_password_hash FROM companies WHERE lower(login_id) = ?").get(loginId);
      if (!company) throw problem(401, "Company login ID was not recognized.");
      if (!company.login_salt || !company.login_password_hash) {
        throw problem(401, "Company login details were not recognized.");
      }
      const candidate = hashPassword(String(body.password || ""), company.login_salt).hash;
      if (!safeEqualHex(candidate, company.login_password_hash)) {
        throw problem(401, "Company login details were not recognized.");
      }
      loginAttempts.delete(request.socket.remoteAddress || "unknown");
      const scopes = createSession(request, response, "employee", company.id);
      return sendJson(response, 200, { scopes, companyId: company.id, role: "employee" });
    }
    const companyId = activeSession?.companyId || (typeof body.companyId === "string" && body.companyId.trim()
      ? body.companyId.trim()
      : defaultCompanyId);
    const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(401, "Company was not recognized.");
    if (!verifyCredentials(body.scope, body.password, body.adminId, companyId)) throw problem(401, "Access details were not recognized.");
    loginAttempts.delete(request.socket.remoteAddress || "unknown");
    const scopes = createSession(request, response, body.scope, companyId, url.pathname === "/api/unlock");
    return sendJson(response, 200, { scopes, companyId });
  }
  if (method === "POST" && url.pathname === "/api/logout") {
    const session = getSession(request);
    if (session) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(session.tokenHash);
    clearSessionCookie(response);
    return sendJson(response, 200, { ok: true });
  }
  if (method === "GET" && url.pathname === "/api/state") {
    const session = requireSession(request);
    const requestedCompany = scopedCompanyId(session, url.searchParams.get("companyId"));
    const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(requestedCompany);
    if (!company) throw problem(404, "Company not found.");
    return sendJson(response, 200, publicState(getState(requestedCompany), session));
  }
  if (method === "GET" && url.pathname === "/api/inventory-report") {
    const session = requireSession(request);
    const requestedCompany = scopedCompanyId(session, url.searchParams.get("companyId"));
    return sendJson(response, 200, inventoryReport(getState(requestedCompany)));
  }
  if (method === "POST" && url.pathname === "/api/action") {
    const session = requireSession(request);
    const body = await readRequestBody(request);
    const actions = {
      "product-save": "inward",
      inward: "inward",
      outward: "outward",
      "hold-add": "outward",
      "hold-sell": "outward",
      "hold-release": "outward",
      import: "import",
      company: "admin",
      restore: "admin"
    };
    const requiredScope = actions[body.action];
    if (!requiredScope && body.action !== "product-delete") throw problem(404, "Unknown action.");
    if (body.action === "hold-release") {
      if (!can(session, "inward") && !can(session, "outward")) requireScope(session, "outward");
    } else if (requiredScope) requireScope(session, requiredScope);
    const companyId = scopedCompanyId(session, body.companyId);
    const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(404, "Company not found.");
    if (body.action === "product-delete") {
      allowLogin(request);
      if (!verifyCredentials("inward", body.data?.inwardPassword, undefined, companyId)) {
        throw problem(403, "Deleting inventory requires this company's Inward/Edit password.");
      }
      loginAttempts.delete(request.socket.remoteAddress || "unknown");
    }
    if (body.action === "company") {
      const name = cleanText(String(body.data?.company ?? ""), "Company name", 160, true);
      if (db.prepare("SELECT id FROM companies WHERE name = ? COLLATE NOCASE AND id != ?").get(name, companyId)) {
        throw problem(409, "A company with this name already exists.");
      }
      const { state, result } = transaction(current => {
        const applied = applyAction(current, body.action, body.data);
        db.prepare("UPDATE companies SET name = ? WHERE id = ?").run(name, companyId);
        return applied;
      }, companyId);
      return sendJson(response, 200, { ...result, state: publicState(state, session) });
    }
    if (body.action === "restore") {
      const result = applyAction(getState(companyId), body.action, body.data);
      saveState(result.state, companyId);
      return sendJson(response, 200, { ...result.result, state: publicState(result.state, session) });
    }
    const { state, result } = transaction(current => applyAction(current, body.action, body.data), companyId);
    return sendJson(response, 200, { ...result, state: publicState(state, session) });
  }
  if (method === "POST" && url.pathname === "/api/credentials") {
    const session = requireSession(request);
    requireScope(session, "admin");
    const body = await readRequestBody(request, 32 * 1024);
    if (!body || typeof body !== "object") throw problem(400, "Invalid credentials update.");
    const updates = scopeNames.filter(scope => body[scope]);
    if (!updates.length) throw problem(400, "Enter at least one new password.");
    const companyId = scopedCompanyId(session, body.companyId);
    if (!db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId)) throw problem(404, "Company not found.");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const scope of updates) {
        updateCredential(scope, body[scope], scope === "admin" ? body.adminId : undefined, companyId);
      }
      db.prepare("DELETE FROM sessions WHERE company_id = ?").run(companyId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    clearSessionCookie(response);
    return sendJson(response, 200, { message: "Access credentials updated." });
  }
  if (method === "GET" && url.pathname === "/api/export.csv") {
    const session = requireSession(request);
    requireScope(session, "export");
    const companyId = scopedCompanyId(session, url.searchParams.get("companyId"));
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="stock_export.csv"',
      "Cache-Control": "no-store"
    });
    response.end(`\ufeff${exportCsv(getState(companyId), url.searchParams)}`);
    return;
  }
  if (method === "GET" && url.pathname === "/api/backup") {
    const session = requireSession(request);
    requireScope(session, "admin");
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can create company backups.");
    const companyId = scopedCompanyId(session, url.searchParams.get("companyId"));
    const company = db.prepare("SELECT name FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(404, "Company not found.");
    const state = getState(companyId);
    const filename = company.name.toLocaleLowerCase().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename || "company"}_stock_backup.json"`,
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({
      ...state,
      companyId,
      companyName: company.name,
      created: new Date().toISOString()
    }, null, 2));
    return;
  }
  if (method === "GET" && url.pathname === "/api/backup.xlsx") {
    const session = requireSession(request);
    requireScope(session, "admin");
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can export company inventory.");
    const companyId = scopedCompanyId(session, url.searchParams.get("companyId"));
    const company = db.prepare("SELECT name FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(404, "Company not found.");
    const state = getState(companyId);
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Inventory");
    worksheet.columns = [
      { header: "Code", key: "code", width: 20 },
      { header: "Category", key: "category", width: 18 },
      { header: "Thickness", key: "thickness", width: 14 },
      { header: "Brand", key: "brand", width: 22 },
      { header: "Coating", key: "coating", width: 20 },
      { header: "Colour", key: "colour", width: 18 },
      { header: "Size", key: "size", width: 18 },
      { header: "Quantity", key: "quantity", width: 14 },
      { header: "Unit", key: "unit", width: 12 },
      { header: "Description", key: "description", width: 32 }
    ];
    worksheet.getRow(1).font = { bold: true };
    worksheet.views = [{ state: "frozen", ySplit: 1 }];
    worksheet.autoFilter = "A1:J1";
    for (const product of state.products) {
      for (const line of product.lines) {
        worksheet.addRow({
          code: product.code,
          category: product.category,
          thickness: product.thickness,
          brand: product.brand,
          coating: product.coating,
          colour: product.colour,
          size: line.size,
          quantity: Number(line.qty),
          unit: line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS"),
          description: product.miscDesc || ""
        });
      }
    }
    const filename = company.name.toLocaleLowerCase().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
    const file = Buffer.from(await workbook.xlsx.writeBuffer());
    response.writeHead(200, {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename || "company"}_inventory.xlsx"`,
      "Cache-Control": "no-store"
    });
    response.end(file);
    return;
  }
  if (method === "GET" && url.pathname === "/api/admin/recycle-bin") {
    const session = requireSession(request);
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can access the recycle bin.");
    const companyId = scopedCompanyId(session, url.searchParams.get("companyId"));
    const company = db.prepare("SELECT name FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(404, "Company not found.");
    purgeExpiredRecycleBin(companyId);
    const state = getState(companyId);
    const entries = state.recycleBin.map(entry => ({
      id: entry.id,
      productId: entry.product.id,
      code: entry.product.code,
      name: entry.product.kind === "misc"
        ? entry.product.miscDesc
        : [entry.product.thickness, entry.product.brand, entry.product.coating, entry.product.colour].filter(Boolean).join(" · "),
      deletedAt: entry.deletedAt,
      expiresAt: Number(entry.deletedAt) + recycleRetentionMs
    }));
    return sendJson(response, 200, { companyId, companyName: company.name, entries });
  }
  if (method === "POST" && url.pathname === "/api/admin/recycle-bin/restore") {
    const session = requireSession(request);
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can restore recycle-bin entries.");
    const body = await readRequestBody(request, 32 * 1024);
    const companyId = scopedCompanyId(session, body.companyId);
    if (!db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId)) throw problem(404, "Company not found.");
    purgeExpiredRecycleBin(companyId);
    const { state, result } = transaction(current => restoreRecycleEntry(current, body.entryId), companyId);
    return sendJson(response, 200, { ...result, state: publicState(state, session) });
  }
  if (method === "POST" && url.pathname === "/api/admin/recycle-bin/delete") {
    const session = requireSession(request);
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can permanently delete recycle-bin entries.");
    const body = await readRequestBody(request, 32 * 1024);
    const companyId = scopedCompanyId(session, body.companyId);
    if (!db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId)) throw problem(404, "Company not found.");
    purgeExpiredRecycleBin(companyId);
    const { result } = transaction(current => permanentlyDeleteRecycleEntry(current, body.entryId), companyId);
    return sendJson(response, 200, result);
  }
  if (method === "POST" && url.pathname === "/api/restore") {
    const session = requireSession(request);
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can restore company backups.");
    const body = await readRequestBody(request);
    const companyId = scopedCompanyId(session, body.companyId);
    const company = db.prepare("SELECT name FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(404, "Company not found.");
    if (body.backup?.companyId && body.backup.companyId !== companyId) {
      throw problem(409, "This backup belongs to a different company.");
    }
    const restored = validateState(body.backup);
    restored.company = company.name;
    saveState(restored, companyId);
    return sendJson(response, 200, { message: "Backup restored.", state: publicState(restored, session) });
  }
  if (method === "GET" && url.pathname === "/api/admin/overview") {
    const session = requireSession(request);
    requireScope(session, "admin");
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can view all companies.");
    const companies = db.prepare("SELECT id, name, created_at FROM companies ORDER BY created_at, name").all();
    const overview = companies.map(company => {
      const state = getState(company.id);
      const heldQty = state.holds
        .filter(hold => hold.active !== false)
        .reduce((sum, hold) => sum + Number(hold.qty || 0), 0);
      return {
        id: company.id,
        name: company.name,
        productCount: state.products.length,
        stockLines: state.products.reduce((sum, product) => sum + product.lines.length, 0),
        stockQuantity: state.products.reduce((sum, product) =>
          sum + product.lines.reduce((lineSum, line) => lineSum + Number(line.qty || 0), 0), 0),
        inwardCount: state.inward.length,
        outwardCount: state.outward.length,
        activeHolds: heldQty
      };
    });
    return sendJson(response, 200, { companies: overview });
  }
  if (method === "GET" && url.pathname === "/api/admin/company-access") {
    const session = requireSession(request);
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can manage company access.");
    const companies = db.prepare("SELECT id, name, login_id FROM companies ORDER BY created_at, name").all();
    return sendJson(response, 200, { companies });
  }
  if (method === "POST" && url.pathname === "/api/admin/company-access") {
    const session = requireSession(request);
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can manage company access.");
    const body = await readRequestBody(request, 32 * 1024);
    const companyId = cleanText(String(body.companyId ?? ""), "Company", 100, true);
    const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId);
    if (!company) throw problem(404, "Company not found.");
    const companyName = body.name === undefined || body.name === ""
      ? null
      : cleanText(String(body.name), "Company name", 160, true);
    if (companyName && db.prepare(
      "SELECT id FROM companies WHERE name = ? COLLATE NOCASE AND id != ?"
    ).get(companyName, companyId)) {
      throw problem(409, "A company with this name already exists.");
    }
    const loginId = body.loginId === undefined || body.loginId === ""
      ? null
      : cleanText(String(body.loginId), "Company login ID", 100, true).toLowerCase();
    if (loginId) {
      if (loginId === process.env.ADMIN_ID?.trim().toLowerCase() ||
          db.prepare("SELECT id FROM companies WHERE lower(login_id) = ? AND id != ?").get(loginId, companyId)) {
        throw problem(409, "That login ID is already in use.");
      }
    }
    const passwordFields = {
      loginPassword: "company login password",
      inward: "inward password",
      outward: "selling password",
      import: "import password",
      export: "export password"
    };
    const supplied = Object.keys(passwordFields).filter(key => body[key] !== undefined && body[key] !== "");
    if (!companyName && !loginId && !supplied.length) {
      throw problem(400, "Provide a company name, login ID, or password to update.");
    }
    for (const key of supplied) {
      if (typeof body[key] !== "string" || body[key].length < 12) {
        throw problem(400, `${passwordFields[key]} must contain at least 12 characters.`);
      }
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      if (companyName) {
        db.prepare("UPDATE companies SET name = ? WHERE id = ?").run(companyName, companyId);
        const state = getState(companyId);
        state.company = companyName;
        saveState(state, companyId);
      }
      if (loginId) db.prepare("UPDATE companies SET login_id = ? WHERE id = ?").run(loginId, companyId);
      if (body.loginPassword) {
        const { salt, hash } = hashPassword(body.loginPassword);
        db.prepare("UPDATE companies SET login_salt = ?, login_password_hash = ? WHERE id = ?")
          .run(salt, hash, companyId);
      }
      for (const scope of ["inward", "outward", "import", "export"]) {
        if (!body[scope]) continue;
        const { salt, hash } = hashPassword(body[scope]);
        db.prepare("UPDATE credentials SET salt = ?, password_hash = ? WHERE company_id = ? AND scope = ?")
          .run(salt, hash, companyId, scope);
      }
      db.prepare("DELETE FROM sessions WHERE company_id = ? AND token_hash != ?")
        .run(companyId, session.tokenHash);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return sendJson(response, 200, { message: "Company login and access credentials updated." });
  }
  if (method === "POST" && url.pathname === "/api/admin/companies") {
    const session = requireSession(request);
    requireScope(session, "admin");
    if (!isMainAdmin(session)) throw problem(403, "Only the main administrator can create companies.");
    const body = await readRequestBody(request, 32 * 1024);
    const name = cleanText(String(body.name ?? ""), "Company name", 160, true);
    if (db.prepare("SELECT id FROM companies WHERE name = ? COLLATE NOCASE").get(name)) {
      throw problem(409, "A company with this name already exists.");
    }
    const loginId = cleanText(String(body.loginId ?? ""), "Company login ID", 100, true).toLowerCase();
    if (db.prepare("SELECT id FROM companies WHERE lower(login_id) = ?").get(loginId)) {
      throw problem(409, "That company login ID is already in use.");
    }
    if (typeof body.loginPassword !== "string" || body.loginPassword.length < 12) {
      throw problem(400, "Company login password must contain at least 12 characters.");
    }
    const login = hashPassword(body.loginPassword);
    const companyId = randomBytes(12).toString("hex");
    const passwords = {};
    for (const scope of scopeNames) {
      if (scope === "admin") continue;
      const password = body.passwords?.[scope];
      if (typeof password !== "string" || password.length < 12) {
        throw problem(400, `${scope} password must contain at least 12 characters.`);
      }
      passwords[scope] = password;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "INSERT INTO companies (id, name, login_id, login_salt, login_password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(
        companyId, name, loginId, login.salt, login.hash, Date.now()
      );
      db.prepare("INSERT INTO company_state (company_id, json) VALUES (?, ?)").run(
        companyId,
        JSON.stringify({ company: name, products: [], inward: [], outward: [], holds: [], adjustments: [], recycleBin: [] })
      );
      const insert = db.prepare(
        "INSERT INTO credentials (company_id, scope, salt, password_hash, admin_id) VALUES (?, ?, ?, ?, ?)"
      );
      for (const scope of ["inward", "outward", "import", "export"]) {
        const password = passwords[scope];
        const { salt, hash } = hashPassword(password);
        insert.run(companyId, scope, salt, hash, null);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return sendJson(response, 200, { company: { id: companyId, name } });
  }

  if (method === "GET" && url.pathname.startsWith("/")) {
    const name = url.pathname.slice(1);
    if (!name || name.includes("..") || name.includes("\\") || name.includes("/")) throw problem(404, "Not found.");
    const path = join(appDir, "public", name);
    if (!existsSync(path)) throw problem(404, "Not found.");
    const content = readFileSync(path);
    response.writeHead(200, { "Content-Type": mimeTypes[extname(path)] || "application/octet-stream", "Cache-Control": "no-cache" });
    response.end(content);
    return;
  }
  throw problem(404, "Not found.");
}

purgeExpiredRecycleBin();
const recycleCleanupTimer = setInterval(() => {
  try {
    purgeExpiredRecycleBin();
  } catch (error) {
    console.error("Recycle-bin expiration sweep failed.", error);
  }
}, 60 * 1000);
recycleCleanupTimer.unref();

const server = createServer((request, response) => {
  handle(request, response).catch(error => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error(error);
    sendJson(response, status, { error: status === 500 ? "Server error. Check server logs." : error.message });
  });
});

server.listen(port, host, () => {
  console.log(`Stock app listening on http://${host}:${port}`);
  console.log(`SQLite database: ${databasePath}`);
});

function shutdown() {
  clearInterval(recycleCleanupTimer);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
