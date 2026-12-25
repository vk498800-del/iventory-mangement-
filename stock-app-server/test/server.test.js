import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";

const appDir = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const port = 42000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${port}`;
let server;

async function request(path, { cookie = "", body, method = "GET" } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const contentType = response.headers.get("content-type") || "";
  const result = contentType.includes("application/json") ? await response.json() : await response.text();
  return {
    status: response.status,
    result,
    cookie: response.headers.get("set-cookie")?.split(";")[0] || cookie
  };
}

async function login(scope, password, adminId = "") {
  const response = await request("/api/login", {
    method: "POST",
    body: { scope, password, adminId }
  });
  assert.equal(response.status, 200);
  return response.cookie;
}

before(async () => {
  server = spawn(process.execPath, [join(appDir, "server.js")], {
    cwd: appDir,
    stdio: "ignore",
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DATABASE_PATH: ":memory:",
      ADMIN_ID: "test-admin",
      ADMIN_PASSWORD: "admin-test-password-2026",
      COMPANY_NAME: "Test Company",
      INWARD_PASSWORD: "inward-test-password-2026",
      OUTWARD_PASSWORD: "selling-test-password-2026",
      IMPORT_PASSWORD: "import-test-password-2026",
      EXPORT_PASSWORD: "export-test-password-2026"
    }
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) throw new Error("Test server exited during startup.");
    try {
      const response = await fetch(`${base}/api/session`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Test server did not start in time.");
});

after(async () => {
  if (!server || server.exitCode !== null) return;
  server.kill();
  await new Promise(resolve => server.once("exit", resolve));
});

test("server enforces roles, stock limits, safe exports, and backup validation", async () => {
  const page = await request("/");
  assert.equal(page.status, 200);
  assert.match(page.result, /<title>Test Company Stock List<\/title>/);
  assert.match(page.result, /Test Company · Stock list · Server-backed data/);
  assert.match(page.result, /id="appTitle">Test Company STOCK LIST/);
  assert.doesNotMatch(page.result, /Managed in server \.env/);
  for (const id of ["accessCompanyName", "accessCompanySelect", "companyBackupCard", "backupCompanySelect", "backupFormatSelect", "companyRestoreFile"]) {
    assert.match(page.result, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(page.result, /Main administrator login<\/h2>/);
  assert.match(page.result, /<th>Stock adjustments<\/th>/);
  for (const id of ["addSizeRowButton", "outEmployeeName", "holdSaleModal", "holdSaleEmployee"]) {
    assert.match(page.result, new RegExp(`id="${id}"`));
  }
  assert.match(page.result, /onclick="window\.addSizeRow\(\)"/);
  for (const category of ["MINI CORRUGATED SHEET", "CRIMPED SHEET", "HERITAGE SHEET MACH"]) {
    assert.match(page.result, new RegExp(`<option>${category}</option>`));
  }
  for (const id of ["inwardGate", "inwardContent", "outGate", "outContent", "importGate", "importContent", "exportGate", "exportContent", "inventoryUpdate", "inventoryUpdateSingleToggle", "inventoryUpdateProduct", "adminGate", "adminContent"]) {
    assert.match(page.result, new RegExp(`id="${id}"`));
  }
  assert.ok(page.result.indexOf('data-page="inventoryUpdate"') < page.result.indexOf('data-page="admin"'));
  assert.equal((await request("/api/inventory-report")).status, 401);

  const inward = await login("inward", "inward-test-password-2026");
  assert.equal((await request("/api/state", { cookie: inward })).result.company, "Test Company");
  const product = {
    id: "test-product",
    code: "TEST-1",
    category: "SHEET",
    thickness: "0.5MM",
    brand: "Test",
    coating: "",
    coatingDesc: "",
    colour: "Blue",
    status: "Active",
    kind: "sheets",
    miscDesc: "",
    miscUnit: "PCS",
    lines: [
      { size: "10 FT", qty: 10, price: "", unit: "PCS" },
      { size: "8 FT", qty: 8, price: "", unit: "PCS" }
    ]
  };
  const saved = await request("/api/action", {
    method: "POST",
    cookie: inward,
    body: { action: "product-save", data: { product } }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.result.state.products[0].lines[0].unit, "PCS");

  const customProduct = {
    id: "custom-product",
    code: "CUSTOM-1",
    category: "SPECIAL ITEM",
    thickness: "",
    brand: "",
    coating: "",
    coatingDesc: "",
    colour: "",
    status: "Active",
    kind: "misc",
    miscDesc: "Custom material",
    miscUnit: "KG",
    lines: [{ size: "Custom material", qty: 6, unit: "KG" }]
  };
  const savedCustomProduct = await request("/api/action", {
    method: "POST",
    cookie: inward,
    body: { action: "product-save", data: { product: customProduct } }
  });
  assert.equal(savedCustomProduct.status, 200);
  assert.equal(savedCustomProduct.result.state.products.find(item => item.id === customProduct.id).lines[0].unit, "KG");

  const deniedSale = await request("/api/action", {
    method: "POST",
    cookie: inward,
    body: {
      action: "outward",
      data: { productId: product.id, size: "10 FT", qty: 1, customer: "Buyer", phone: "000", employeeName: "Staff", date: "2026-12-23" }
    }
  });
  assert.equal(deniedSale.status, 403);

  const unlocked = await request("/api/unlock", {
    method: "POST",
    cookie: inward,
    body: { scope: "outward", password: "selling-test-password-2026" }
  });
  assert.equal(unlocked.status, 200);
  const outward = unlocked.cookie;
  const staleProductSale = await request("/api/action", {
    method: "POST",
    cookie: outward,
    body: {
      action: "outward",
      data: {
        items: [{ productId: "deleted-product", size: "10 FT", qty: 1 }],
        customer: "Buyer",
        phone: "000",
        employeeName: "Staff",
        date: "2026-12-23"
      }
    }
  });
  assert.equal(staleProductSale.status, 404);
  assert.match(staleProductSale.result.error, /Refresh inventory/);
  const hold = await request("/api/action", {
    method: "POST",
    cookie: outward,
    body: {
      action: "hold-add",
      data: { productId: product.id, size: "10 FT", qty: 7, salesperson: "Staff", customer: "Buyer", date: "2026-12-23" }
    }
  });
  assert.equal(hold.status, 200);

  const oversell = await request("/api/action", {
    method: "POST",
    cookie: outward,
    body: {
      action: "outward",
      data: {
        items: [
          { productId: product.id, size: "10 FT", qty: 2 },
          { productId: product.id, size: "10 FT", qty: 2 }
        ],
        customer: "Buyer",
        phone: "000",
        employeeName: "Staff",
        date: "2026-12-23"
      }
    }
  });
  assert.equal(oversell.status, 409);

  const sale = await request("/api/action", {
    method: "POST",
    cookie: outward,
    body: {
      action: "outward",
      data: {
        items: [
          { productId: product.id, size: "10 FT", qty: 3 },
          { productId: product.id, size: "8 FT", qty: 2 }
        ],
        customer: "Buyer",
        phone: "000",
        employeeName: "Staff",
        date: "2026-12-23"
      }
    }
  });
  assert.equal(sale.status, 200);
  assert.equal(sale.result.state.products[0].lines[0].qty, 7);
  assert.equal(sale.result.state.products[0].lines[1].qty, 6);
  assert.equal(sale.result.state.holds[0].qty, 7);
  assert.equal(sale.result.state.outward.length, 2);
  assert.equal(sale.result.state.outward[0].saleId, sale.result.state.outward[1].saleId);
  assert.equal(sale.result.state.outward[0].employeeName, "Staff");

  const heldForDirectSale = await request("/api/action", {
    method: "POST",
    cookie: outward,
    body: {
      action: "hold-add",
      data: { productId: product.id, size: "8 FT", qty: 2, salesperson: "Staff", customer: "Hold Buyer", date: "2026-12-23" }
    }
  });
  assert.equal(heldForDirectSale.status, 200);
  const soldHold = await request("/api/action", {
    method: "POST",
    cookie: outward,
    body: {
      action: "hold-sell",
      data: { id: heldForDirectSale.result.state.holds[0].id, employeeName: "Hold Seller", phone: "111", date: "2026-12-23" }
    }
  });
  assert.equal(soldHold.status, 200);
  assert.equal(soldHold.result.state.products[0].lines[1].qty, 4);
  assert.equal(soldHold.result.state.holds[0].active, false);
  assert.equal(soldHold.result.state.holds[0].soldBy, "Hold Seller");
  assert.equal(soldHold.result.state.outward[0].employeeName, "Hold Seller");

  const inwardUnlocked = await request("/api/unlock", {
    method: "POST",
    cookie: outward,
    body: { scope: "inward", password: "inward-test-password-2026" }
  });
  assert.equal(inwardUnlocked.status, 200);
  const stockEditor = inwardUnlocked.cookie;
  const receipt = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: {
      action: "inward",
      data: { productId: product.id, size: "8 FT", qty: 2, date: "2026-12-23" }
    }
  });
  assert.equal(receipt.status, 200);
  const editedProduct = structuredClone(receipt.result.state.products[0]);
  editedProduct.lines[0].qty += 1;
  editedProduct.lines[1].qty -= 1;
  const edited = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: { action: "product-save", data: { product: editedProduct } }
  });
  assert.equal(edited.status, 200);
  const reportResponse = await request("/api/inventory-report", { cookie: stockEditor });
  assert.equal(reportResponse.status, 200);
  const tenFt = reportResponse.result.items.find(item => item.code === "TEST-1" && item.size === "10 FT");
  assert.deepEqual(
    { opening: tenFt.openingQty, inward: tenFt.inwardQty, adjustment: tenFt.adjustmentQty, outward: tenFt.outwardQty, current: tenFt.currentQty },
    { opening: 10, inward: 0, adjustment: 1, outward: 3, current: 8 }
  );
  const eightFt = reportResponse.result.items.find(item => item.code === "TEST-1" && item.size === "8 FT");
  assert.deepEqual(
    { opening: eightFt.openingQty, inward: eightFt.inwardQty, adjustment: eightFt.adjustmentQty, outward: eightFt.outwardQty, current: eightFt.currentQty },
    { opening: 8, inward: 2, adjustment: -1, outward: 4, current: 5 }
  );
  assert.equal(Object.hasOwn(tenFt, "customer"), false);

  const employeeOnThisBrowser = await login("inward", "inward-test-password-2026");
  const employeeOnAnotherComputer = await login("outward", "selling-test-password-2026");
  const adminLogin = await request("/api/login", {
    method: "POST",
    cookie: employeeOnThisBrowser,
    body: { companyId: "test-admin", password: "admin-test-password-2026" }
  });
  assert.equal(adminLogin.status, 200);
  assert.deepEqual(adminLogin.result.scopes, ["admin"]);
  assert.equal((await request("/api/state", { cookie: employeeOnThisBrowser })).status, 401);
  assert.equal((await request("/api/state", { cookie: employeeOnAnotherComputer })).status, 200);
  assert.equal((await request("/api/admin/overview", { cookie: employeeOnAnotherComputer })).status, 403);

  const importer = await login("import", "import-test-password-2026");
  const imported = await request("/api/action", {
    method: "POST",
    cookie: importer,
    body: {
      action: "import",
      data: { products: [{ ...product, lines: [{ size: "6 FT", qty: 5, price: "", unit: "PCS" }] }] }
    }
  });
  assert.equal(imported.status, 200);
  const importedLine = (await request("/api/inventory-report", { cookie: stockEditor })).result.items
    .find(item => item.code === "TEST-1" && item.size === "6 FT");
  assert.deepEqual(
    { opening: importedLine.openingQty, inward: importedLine.inwardQty, outward: importedLine.outwardQty, current: importedLine.currentQty },
    { opening: 0, inward: 5, outward: 0, current: 5 }
  );

  const admin = await login("admin", "admin-test-password-2026", "test-admin");
  const deniedSpreadsheetExport = await fetch(`${base}/api/backup.xlsx`, {
    headers: { Cookie: stockEditor }
  });
  assert.equal(deniedSpreadsheetExport.status, 403);
  const spreadsheetExport = await fetch(`${base}/api/backup.xlsx`, {
    headers: { Cookie: admin }
  });
  assert.equal(spreadsheetExport.status, 200);
  assert.match(spreadsheetExport.headers.get("content-type"), /spreadsheetml\.sheet/);
  const spreadsheet = new ExcelJS.Workbook();
  await spreadsheet.xlsx.load(Buffer.from(await spreadsheetExport.arrayBuffer()));
  const inventorySheet = spreadsheet.getWorksheet("Inventory");
  assert.equal(inventorySheet.getCell("A1").value, "Code");
  assert.equal(inventorySheet.getCell("A2").value, "TEST-1");
  assert.equal(inventorySheet.getCell("H2").value, 8);
  const createdCompany = await request("/api/admin/companies", {
    method: "POST",
    cookie: admin,
    body: {
      name: "Roofing Division",
      loginId: "roof-employee",
      loginPassword: "roof-employee-password-2026",
      passwords: {
        inward: "roof-inward-password-2026",
        outward: "roof-outward-password-2026",
        import: "roof-import-password-2026",
        export: "roof-export-password-2026"
      }
    }
  });
  assert.equal(createdCompany.status, 200);
  const roofingId = createdCompany.result.company.id;
  const roofingCompanyLogin = await request("/api/login", {
    method: "POST",
    body: {
      companyId: "roof-employee",
      password: "roof-employee-password-2026"
    }
  });
  assert.equal(roofingCompanyLogin.status, 200);
  assert.equal(roofingCompanyLogin.result.companyId, roofingId);
  const roofingInwardUnlock = await request("/api/unlock", {
    method: "POST",
    cookie: roofingCompanyLogin.cookie,
    body: { scope: "inward", password: "roof-inward-password-2026" }
  });
  assert.equal(roofingInwardUnlock.status, 200);
  const deniedOtherCompanyPassword = await request("/api/unlock", {
    method: "POST",
    cookie: roofingInwardUnlock.cookie,
    body: { scope: "inward", password: "inward-test-password-2026" }
  });
  assert.equal(deniedOtherCompanyPassword.status, 401);
  const roofingState = await request("/api/state", { cookie: roofingInwardUnlock.cookie });
  assert.equal(roofingState.status, 200);
  assert.deepEqual(roofingState.result.products, []);
  const mainOverviewByRoofAdmin = await request("/api/admin/overview", { cookie: roofingInwardUnlock.cookie });
  assert.equal(mainOverviewByRoofAdmin.status, 403);
  const crossState = await request(`/api/state?companyId=main`, { cookie: roofingInwardUnlock.cookie });
  assert.equal(crossState.status, 200);
  assert.deepEqual(crossState.result.products, []);
  assert.equal(crossState.result.company, "Roofing Division");
  const updatedCompanyAccess = await request("/api/admin/company-access", {
    method: "POST",
    cookie: admin,
    body: {
      companyId: roofingId,
      name: "Roofing Division Updated",
      loginId: "roof-employee-updated",
      loginPassword: "roof-employee-updated-2026",
      inward: "roof-inward-updated-2026"
    }
  });
  assert.equal(updatedCompanyAccess.status, 200);
  const oldCompanyLogin = await request("/api/login", {
    method: "POST",
    body: { companyId: "roof-employee", password: "roof-employee-password-2026" }
  });
  assert.equal(oldCompanyLogin.status, 401);
  const updatedEmployee = await request("/api/login", {
    method: "POST",
    body: { companyId: "roof-employee-updated", password: "roof-employee-updated-2026" }
  });
  assert.equal(updatedEmployee.status, 200);
  const wrongCompanyDeletePassword = await request("/api/action", {
    method: "POST",
    cookie: updatedEmployee.cookie,
    body: {
      action: "product-delete",
      data: { id: "missing-product", inwardPassword: "inward-test-password-2026" }
    }
  });
  assert.equal(wrongCompanyDeletePassword.status, 403);
  const correctCompanyDeletePassword = await request("/api/action", {
    method: "POST",
    cookie: updatedEmployee.cookie,
    body: {
      action: "product-delete",
      data: { id: "missing-product", inwardPassword: "roof-inward-updated-2026" }
    }
  });
  assert.equal(correctCompanyDeletePassword.status, 404);
  const updatedCompanyInwardUnlock = await request("/api/unlock", {
    method: "POST",
    cookie: updatedEmployee.cookie,
    body: { scope: "inward", password: "roof-inward-updated-2026" }
  });
  assert.equal(updatedCompanyInwardUnlock.status, 200);
  const renamedCompanyState = await request("/api/state", { cookie: updatedCompanyInwardUnlock.cookie });
  assert.equal(renamedCompanyState.result.company, "Roofing Division Updated");
  const companySpecificBackup = await request(`/api/backup?companyId=${roofingId}`, { cookie: admin });
  assert.equal(companySpecificBackup.status, 200);
  assert.equal(companySpecificBackup.result.companyId, roofingId);
  assert.equal(companySpecificBackup.result.companyName, "Roofing Division Updated");
  const crossCompanyRestore = await request("/api/restore", {
    method: "POST",
    cookie: admin,
    body: { companyId: "main", backup: companySpecificBackup.result }
  });
  assert.equal(crossCompanyRestore.status, 409);
  const expiredRecycleBackup = structuredClone(companySpecificBackup.result);
  expiredRecycleBackup.recycleBin = [{
    id: "expired-recycle-entry",
    deletedAt: Date.now() - 30 * 24 * 60 * 60 * 1000 - 1,
    productIndex: 0,
    product: { ...product, id: "expired-product", code: "EXPIRED-1" }
  }];
  const restoredExpiredBackup = await request("/api/restore", {
    method: "POST",
    cookie: admin,
    body: { companyId: roofingId, backup: expiredRecycleBackup }
  });
  assert.equal(restoredExpiredBackup.status, 200);
  const expiredEntries = await request(`/api/admin/recycle-bin?companyId=${roofingId}`, { cookie: admin });
  assert.equal(expiredEntries.status, 200);
  assert.equal(expiredEntries.result.entries.length, 0);
  const rejectedCompanyRename = await request("/api/admin/company-access", {
    method: "POST",
    cookie: admin,
    body: { companyId: roofingId, name: "Test Company" }
  });
  assert.equal(rejectedCompanyRename.status, 409);
  assert.equal((await request("/api/state", { cookie: admin })).result.company, "Test Company");
  const backup = await request("/api/backup", { cookie: admin });
  assert.equal(backup.status, 200);
  assert.equal(backup.result.adjustments.length, 2);

  const releaseTestHold = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: {
      action: "hold-add",
      data: { productId: product.id, size: "8 FT", qty: 0.5, salesperson: "Staff", customer: "Release Test", date: "2026-12-24" }
    }
  });
  assert.equal(releaseTestHold.status, 200);
  const inwardOnly = await login("inward", "inward-test-password-2026");
  const releasedByInward = await request("/api/action", {
    method: "POST",
    cookie: inwardOnly,
    body: { action: "hold-release", data: { id: releaseTestHold.result.state.holds[0].id, date: "2026-12-24" } }
  });
  assert.equal(releasedByInward.status, 200);

  const released = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: { action: "hold-release", data: { id: sale.result.state.holds[0].id, date: "2026-12-24" } }
  });
  assert.equal(released.status, 200);
  const deniedProductDelete = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: { action: "product-delete", data: { id: product.id } }
  });
  assert.equal(deniedProductDelete.status, 403);
  const rejectedProductDeletePassword = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: { action: "product-delete", data: { id: product.id, inwardPassword: "wrong-password" } }
  });
  assert.equal(rejectedProductDeletePassword.status, 403);
  const deleted = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: { action: "product-delete", data: { id: product.id, inwardPassword: "inward-test-password-2026" } }
  });
  assert.equal(deleted.status, 200);
  const deletedReport = await request("/api/inventory-report", { cookie: stockEditor });
  assert.equal(deletedReport.result.items.some(item => item.productId === product.id), false);
  const recycleBin = await request(`/api/admin/recycle-bin?companyId=main`, { cookie: admin });
  assert.equal(recycleBin.status, 200);
  assert.equal(recycleBin.result.entries.length, 1);
  assert.equal(recycleBin.result.entries[0].code, "TEST-1");
  assert.equal(recycleBin.result.entries[0].expiresAt - recycleBin.result.entries[0].deletedAt, 30 * 24 * 60 * 60 * 1000);
  const employeeRecycleBin = await request("/api/admin/recycle-bin?companyId=main", { cookie: stockEditor });
  assert.equal(employeeRecycleBin.status, 403);
  const restoredFromBin = await request("/api/admin/recycle-bin/restore", {
    method: "POST",
    cookie: admin,
    body: { companyId: "main", entryId: recycleBin.result.entries[0].id }
  });
  assert.equal(restoredFromBin.status, 200);
  assert.equal(restoredFromBin.result.state.products.find(item => item.id === product.id).lines[0].qty, 8);
  const emptyRecycleBin = await request("/api/admin/recycle-bin?companyId=main", { cookie: admin });
  assert.equal(emptyRecycleBin.result.entries.length, 0);
  const recoveredReport = await request("/api/inventory-report", { cookie: stockEditor });
  const recoveredTenFt = recoveredReport.result.items.find(item => item.code === "TEST-1" && item.size === "10 FT");
  assert.deepEqual(
    { adjustment: recoveredTenFt.adjustmentQty, current: recoveredTenFt.currentQty, opening: recoveredTenFt.openingQty },
    { adjustment: 1, current: 8, opening: 10 }
  );

  const deletedAgain = await request("/api/action", {
    method: "POST",
    cookie: stockEditor,
    body: { action: "product-delete", data: { id: product.id, inwardPassword: "inward-test-password-2026" } }
  });
  assert.equal(deletedAgain.status, 200);
  const secondRecycleBin = await request("/api/admin/recycle-bin?companyId=main", { cookie: admin });
  assert.equal(secondRecycleBin.result.entries.length, 1);
  const deniedPermanentDelete = await request("/api/admin/recycle-bin/delete", {
    method: "POST",
    cookie: stockEditor,
    body: { companyId: "main", entryId: secondRecycleBin.result.entries[0].id }
  });
  assert.equal(deniedPermanentDelete.status, 403);
  const permanentlyDeleted = await request("/api/admin/recycle-bin/delete", {
    method: "POST",
    cookie: admin,
    body: { companyId: "main", entryId: secondRecycleBin.result.entries[0].id }
  });
  assert.equal(permanentlyDeleted.status, 200);
  assert.match(permanentlyDeleted.result.message, /Transaction history is retained/);
  const emptyAfterPermanentDelete = await request("/api/admin/recycle-bin?companyId=main", { cookie: admin });
  assert.equal(emptyAfterPermanentDelete.result.entries.length, 0);

  const actionRestored = await request("/api/action", {
    method: "POST",
    cookie: admin,
    body: { action: "restore", data: { backup: backup.result } }
  });
  assert.equal(actionRestored.status, 200, JSON.stringify(actionRestored.result));
  const actionRestoredReport = await request("/api/inventory-report", { cookie: admin });
  const restoredTenFt = actionRestoredReport.result.items.find(item => item.code === "TEST-1" && item.size === "10 FT");
  assert.equal(restoredTenFt.adjustmentQty, 1);

  const invalid = structuredClone(backup.result);
  invalid.products[0].lines[0].qty = -1;
  const rejectedRestore = await request("/api/restore", {
    method: "POST",
    cookie: admin,
    body: { backup: invalid }
  });
  assert.equal(rejectedRestore.status, 400);
  const restored = await request("/api/restore", {
    method: "POST",
    cookie: admin,
    body: { backup: backup.result }
  });
  assert.equal(restored.status, 200);

  const legacyBackup = structuredClone(backup.result);
  legacyBackup.outgoing = legacyBackup.outward;
  delete legacyBackup.outward;
  delete legacyBackup.adjustments;
  const restoredLegacyBackup = await request("/api/restore", {
    method: "POST",
    cookie: admin,
    body: { backup: legacyBackup }
  });
  assert.equal(restoredLegacyBackup.status, 200);
  assert.equal(restoredLegacyBackup.result.state.outward.length, backup.result.outward.length);

  const credentialChange = await request("/api/credentials", {
    method: "POST",
    cookie: admin,
    body: { inward: "new-inward-password-2026" }
  });
  assert.equal(credentialChange.status, 200);
  assert.match(credentialChange.cookie, /^stock_session=$/);
  assert.equal((await request("/api/state", { cookie: admin })).status, 401);
  assert.equal((await request("/api/state", { cookie: stockEditor })).status, 401);
  const oldPassword = await request("/api/login", {
    method: "POST",
    body: { scope: "inward", password: "inward-test-password-2026" }
  });
  assert.equal(oldPassword.status, 401);
  const updatedInward = await login("inward", "new-inward-password-2026");
  assert.ok(updatedInward);

  const template = readFileSync(join(appDir, "template.html"), "utf8");
  assert.match(template, /function savePasswords\(\)\{alert\("Password changes are available only through the server-backed Admin Control\."\)\}/);
  assert.match(template, /function saveAdmin\(\)\{alert\("Admin changes are available only through the server-backed Admin Control\."\)\}/);
  assert.doesNotMatch(template, /function savePasswords\(\)\{[^}]*settings\[k\]=v/);
  assert.doesNotMatch(template, /function saveAdmin\(\)\{[^}]*settings\.adminPass=/);
  assert.doesNotMatch(template, /onclick="(?:openHoldManager|editProduct|deleteProduct|releaseHold)\('\$\{[^}]+\}'\)"/);
  assert.match(template, /data-product-id="\$\{esc\(p\.id\)\}"/);
  assert.match(template, /data-hold-id="\$\{esc\(h\.id\)\}"/);
  assert.doesNotMatch(template, /<option value="\$\{p\.id\}"/);
  assert.match(template, /Stock: \$\{p\.lines\.map/);
  assert.match(template, /p\.kind==="misc"\?\(p\.miscUnit\|\|"PCS"\)/);
});
