let serverScopes = [];
let serverCompanyId = "main";
let stateSyncPromise = null;
let inventoryUpdateItems = [];
let adminCompanies = [];
let activeHoldSaleId = null;

function cacheState(state) {
  sessionStorage.setItem("rt_products", JSON.stringify(state.products || []));
  sessionStorage.setItem("rt_inward", JSON.stringify(state.inward || []));
  sessionStorage.setItem("rt_outward", JSON.stringify(state.outward || []));
  sessionStorage.setItem("rt_holds", JSON.stringify(state.holds || []));
  sessionStorage.setItem("rt_settings", JSON.stringify({ company: state.company || "Stock Inventory" }));
  sessionStorage.setItem("rt_server_ready", "1");
}

function stateMatchesCache(state) {
  const keys = [
    ["rt_products", state.products || []],
    ["rt_inward", state.inward || []],
    ["rt_outward", state.outward || []],
    ["rt_holds", state.holds || []]
  ];
  return keys.every(([key, value]) => sessionStorage.getItem(key) === JSON.stringify(value)) &&
    JSON.parse(sessionStorage.getItem("rt_settings") || "{}").company === (state.company || "Stock Inventory");
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    if (contentType.includes("application/json")) {
      const body = await response.json();
      message = body.error || message;
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  if (contentType.includes("application/json")) return response.json();
  return response;
}

function showNotice(message, isError = false) {
  let node = document.getElementById("serverNotice");
  if (!node) {
    node = document.createElement("div");
    node.id = "serverNotice";
    node.className = "notice";
    node.setAttribute("role", "status");
    document.querySelector(".wrap").prepend(node);
  }
  node.classList.toggle("error", isError);
  node.classList.toggle("success", !isError);
  node.textContent = message;
}

function showLogin() {
  if (document.getElementById("serverLoginModal")) return;
  const backdrop = document.createElement("div");
  backdrop.id = "serverLoginModal";
  backdrop.className = "modalback";
  backdrop.innerHTML = `
    <div class="modal" style="width:min(520px,100%);position:relative" role="dialog" aria-modal="true" aria-labelledby="serverLoginTitle">
      <button id="serverAdminLoginLink" type="button" class="btn light" style="position:absolute;right:18px;top:18px">Admin Login</button>
      <h2 id="serverLoginTitle" style="padding-right:130px">Company Login</h2>
      <p class="muted">Enter your company login details.</p>
      <div style="margin-top:12px">
        <label for="serverLoginCompany">COMPANY LOGIN ID</label>
        <input id="serverLoginCompany" autocomplete="username" placeholder="Company login ID">
      </div>
      <div style="margin-top:10px">
        <label for="serverLoginPassword">COMPANY PASSWORD</label>
        <input id="serverLoginPassword" type="password" autocomplete="current-password">
      </div>
      <button id="serverLoginButton" class="btn primary" style="width:100%;margin-top:14px">Open company inventory</button>
      <div id="serverLoginError" class="notice error hidden" role="alert" style="margin-bottom:0"></div>
    </div>`;
  document.body.appendChild(backdrop);
  const company = document.getElementById("serverLoginCompany");
  const password = document.getElementById("serverLoginPassword");
  const error = document.getElementById("serverLoginError");
  const button = document.getElementById("serverLoginButton");
  company.addEventListener("change", () => {
    sessionStorage.setItem("rt_login_company", company.value);
  });
  const savedCompany = sessionStorage.getItem("rt_login_company");
  if (savedCompany) company.value = savedCompany;
  document.getElementById("serverAdminLoginLink").addEventListener("click", () => {
    const existing = document.getElementById("serverAdminLoginModal");
    if (existing) {
      existing.classList.remove("hidden");
      return;
    }
    const adminBackdrop = document.createElement("div");
    adminBackdrop.id = "serverAdminLoginModal";
    adminBackdrop.className = "modalback";
    adminBackdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="serverAdminLoginTitle">
        <h2 id="serverAdminLoginTitle">Main Admin Login</h2>
        <p class="muted">Restricted parent administrator access.</p>
        <div style="margin-top:10px">
          <label for="serverAdminId">ADMIN LOGIN ID</label>
          <input id="serverAdminId" autocomplete="username" placeholder="Admin login ID">
        </div>
        <div style="margin-top:10px">
          <label for="serverAdminPassword">ADMIN PASSWORD</label>
          <input id="serverAdminPassword" type="password" autocomplete="current-password">
        </div>
        <div id="serverAdminLoginError" class="notice error hidden" role="alert"></div>
        <div class="row" style="margin-top:14px">
          <button id="serverAdminSubmit" class="btn primary" style="flex:1">Open admin portal</button>
          <button id="serverAdminCancel" class="btn light" type="button">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(adminBackdrop);
    const adminId = document.getElementById("serverAdminId");
    const adminPassword = document.getElementById("serverAdminPassword");
    const adminError = document.getElementById("serverAdminLoginError");
    const adminSubmit = document.getElementById("serverAdminSubmit");
    const submitAdmin = async () => {
      adminSubmit.disabled = true;
      adminError.classList.add("hidden");
      try {
        if (!adminId.value.trim()) throw new Error("Enter the main admin login ID.");
        const result = await api("/api/login", {
          method: "POST",
          body: JSON.stringify({ companyId: adminId.value, password: adminPassword.value })
        });
        if (result.role !== "parent-admin") throw new Error("This login is not a main administrator.");
        serverScopes = result.scopes;
        serverCompanyId = result.companyId || "main";
        const state = await api("/api/state");
        cacheState(state);
        sessionStorage.removeItem("rt_server_page");
        location.reload();
      } catch (loginError) {
        adminError.textContent = loginError.message;
        adminError.classList.remove("hidden");
        adminSubmit.disabled = false;
      }
    };
    adminSubmit.addEventListener("click", submitAdmin);
    adminPassword.addEventListener("keydown", event => {
      if (event.key === "Enter") submitAdmin();
    });
    document.getElementById("serverAdminCancel").addEventListener("click", () => {
      adminBackdrop.remove();
    });
  });
  const submit = async () => {
    button.disabled = true;
    error.classList.add("hidden");
    try {
      if (!company.value.trim()) throw new Error("Enter a company login ID.");
      const result = await api("/api/login", {
        method: "POST",
        body: JSON.stringify({
          companyId: company.value,
          password: password.value
        })
      });
      serverScopes = result.scopes;
      serverCompanyId = result.companyId || "main";
      const state = await api("/api/state");
      cacheState(state);
      sessionStorage.removeItem("rt_server_page");
      location.reload();
    } catch (loginError) {
      error.textContent = loginError.message;
      error.classList.remove("hidden");
      button.disabled = false;
    }
  };
  button.addEventListener("click", submit);
  password.addEventListener("keydown", event => {
    if (event.key === "Enter") submit();
  });
  company.addEventListener("keydown", event => {
    if (event.key === "Enter") password.focus();
  });
}

function allowed(scope) {
  return serverScopes.includes("admin") || serverScopes.includes(scope);
}

async function loadCompanyOverview() {
  try {
    const result = await api("/api/admin/overview");
    document.getElementById("companyOverviewBody").innerHTML = result.companies.map(company => `
      <tr>
        <td><strong>${window.esc(company.name)}</strong></td>
        <td>${window.fmt(company.productCount)}</td>
        <td>${window.fmt(company.stockLines)}</td>
        <td>${window.fmt(company.stockQuantity)}</td>
        <td>${window.fmt(company.inwardCount)}</td>
        <td>${window.fmt(company.outwardCount)}</td>
        <td>${window.fmt(company.activeHolds)}</td>
      </tr>
    `).join("");
  } catch (error) {
    document.getElementById("companyOverviewBody").innerHTML =
      `<tr><td colspan="7" class="error">${window.esc(error.message)}</td></tr>`;
  }
}

async function loadCompanyAccess() {
  const message = document.getElementById("companyAccessMsg");
  try {
    const result = await api("/api/admin/company-access");
    adminCompanies = result.companies;
    const select = document.getElementById("accessCompanySelect");
    const selectedId = select.value || serverCompanyId;
    const options = adminCompanies.map(company =>
      `<option value="${window.esc(company.id)}">${window.esc(company.name)}</option>`
    ).join("");
    select.innerHTML = options;
    select.value = adminCompanies.some(company => company.id === selectedId)
      ? selectedId
      : adminCompanies[0]?.id || "";
    select.onchange = () => {
      const company = adminCompanies.find(item => item.id === select.value);
      document.getElementById("accessCompanyName").value = company?.name || "";
      document.getElementById("accessCompanyLoginId").value = company?.login_id || "";
    };
    select.onchange();
    const backupSelect = document.getElementById("backupCompanySelect");
    const backupSelectedId = backupSelect.value || serverCompanyId;
    backupSelect.innerHTML = options;
    backupSelect.value = adminCompanies.some(company => company.id === backupSelectedId)
      ? backupSelectedId
      : adminCompanies[0]?.id || "";
    backupSelect.onchange = loadRecycleBin;
    await loadRecycleBin();
  } catch (error) {
    message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
  }
}

async function loadRecycleBin() {
  const body = document.getElementById("recycleBinBody");
  const companyId = document.getElementById("backupCompanySelect").value;
  if (!companyId) {
    body.innerHTML = '<tr><td colspan="4" class="empty">Select a company to view deleted inventory.</td></tr>';
    return;
  }
  try {
    const result = await api(`/api/admin/recycle-bin?companyId=${encodeURIComponent(companyId)}`);
    if (!result.entries.length) {
      body.innerHTML = '<tr><td colspan="4" class="empty">Recycle bin is empty for this company.</td></tr>';
      return;
    }
    body.innerHTML = result.entries.map(entry => `
      <tr>
        <td><strong>${window.esc(entry.code)}</strong>${entry.name ? `<div class="muted small">${window.esc(entry.name)}</div>` : ""}</td>
        <td>${window.esc(new Date(entry.deletedAt).toLocaleString())}</td>
        <td>${window.esc(new Date(entry.expiresAt).toLocaleString())}</td>
        <td><div class="actions"><button class="btn light" type="button" data-restore-recycle="${window.esc(entry.id)}">Restore</button><button class="btn danger" type="button" data-delete-recycle="${window.esc(entry.id)}">Delete permanently</button></div></td>
      </tr>
    `).join("");
    body.querySelectorAll("[data-restore-recycle]").forEach(button => {
      button.addEventListener("click", () => restoreRecycleBinEntry(companyId, button.dataset.restoreRecycle, button));
    });
    body.querySelectorAll("[data-delete-recycle]").forEach(button => {
      button.addEventListener("click", () => permanentlyDeleteRecycleBinEntry(companyId, button.dataset.deleteRecycle, button));
    });
  } catch (error) {
    body.innerHTML = `<tr><td colspan="4" class="notice error">${window.esc(error.message)}</td></tr>`;
  }
}

async function restoreRecycleBinEntry(companyId, entryId, button) {
  const message = document.getElementById("companyBackupMsg");
  const company = adminCompanies.find(item => item.id === companyId);
  if (!confirm(`Restore this inventory entry to ${company?.name || "the selected company"}?`)) return;
  button.disabled = true;
  try {
    const result = await api("/api/admin/recycle-bin/restore", {
      method: "POST",
      body: JSON.stringify({ companyId, entryId })
    });
    if (companyId === serverCompanyId) {
      cacheState(result.state);
      products = result.state.products || [];
      inward = result.state.inward || [];
      outward = result.state.outward || [];
      holds = result.state.holds || [];
      settings = { ...settings, company: result.state.company };
      window.renderAll();
      window.renderCompany();
    }
    message.innerHTML = `<div class="notice success">${window.esc(result.message)}</div>`;
    await loadRecycleBin();
    await loadCompanyOverview();
  } catch (error) {
    button.disabled = false;
    message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
  }
}

async function permanentlyDeleteRecycleBinEntry(companyId, entryId, button) {
  const message = document.getElementById("companyBackupMsg");
  const company = adminCompanies.find(item => item.id === companyId);
  if (!confirm(`Permanently delete this recovery copy from ${company?.name || "the selected company"}? It cannot be restored. Historical transaction records will be retained.`)) return;
  button.disabled = true;
  try {
    const result = await api("/api/admin/recycle-bin/delete", {
      method: "POST",
      body: JSON.stringify({ companyId, entryId })
    });
    message.innerHTML = `<div class="notice success">${window.esc(result.message)}</div>`;
    await loadRecycleBin();
  } catch (error) {
    button.disabled = false;
    message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
  }
}

window.saveCompanyAccess = async function () {
  const message = document.getElementById("companyAccessMsg");
  const previousName = adminCompanies.find(item =>
    item.id === document.getElementById("accessCompanySelect").value
  )?.name;
  const body = {
    companyId: document.getElementById("accessCompanySelect").value,
    name: document.getElementById("accessCompanyName").value.trim(),
    loginId: document.getElementById("accessCompanyLoginId").value.trim(),
    loginPassword: document.getElementById("accessCompanyLoginPassword").value,
    inward: document.getElementById("accessInwardPassword").value,
    outward: document.getElementById("accessOutwardPassword").value,
    import: document.getElementById("accessImportPassword").value,
    export: document.getElementById("accessExportPassword").value
  };
  try {
    const result = await api("/api/admin/company-access", {
      method: "POST",
      body: JSON.stringify(body)
    });
    if (body.companyId === serverCompanyId && body.name !== previousName) {
      settings.company = body.name;
      sessionStorage.setItem("rt_settings", JSON.stringify({ company: body.name }));
      window.renderCompany();
    }
    ["accessCompanyLoginPassword", "accessInwardPassword", "accessOutwardPassword",
      "accessImportPassword", "accessExportPassword"].forEach(id => {
      document.getElementById(id).value = "";
    });
    message.innerHTML = `<div class="notice success">${window.esc(result.message)}</div>`;
    await loadCompanyAccess();
    await loadCompanyOverview();
  } catch (error) {
    message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
  }
};

window.createCompany = async function () {
  const message = document.getElementById("createCompanyMsg");
  try {
    await api("/api/admin/companies", {
      method: "POST",
      body: JSON.stringify({
        name: document.getElementById("newCompanyName").value,
        loginId: document.getElementById("newCompanyLoginId").value,
        loginPassword: document.getElementById("newCompanyLoginPass").value,
        passwords: {
          inward: document.getElementById("newCompanyInwardPass").value,
          outward: document.getElementById("newCompanyOutwardPass").value,
          import: document.getElementById("newCompanyImportPass").value,
          export: document.getElementById("newCompanyExportPass").value
        }
      })
    });
    message.innerHTML = '<div class="notice success">Company login created.</div>';
    document.getElementById("newCompanyName").value = "";
    document.getElementById("newCompanyLoginId").value = "";
    document.getElementById("newCompanyLoginPass").value = "";
    ["newCompanyInwardPass", "newCompanyOutwardPass", "newCompanyImportPass", "newCompanyExportPass"]
      .forEach(id => document.getElementById(id).value = "");
    await loadCompanyOverview();
    await loadCompanyAccess();
  } catch (error) {
    message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
  }
};

function pageScope(page) {
  return ({ inward: "inward", outward: "outward", import: "import", export: "export", admin: "admin" })[page];
}

function updateOutwardItemRow(row) {
  const productSelect = row.querySelector(".outward-product");
  const sizeSelect = row.querySelector(".outward-size");
  const hint = row.querySelector(".outward-available");
  const product = products.find(item => item.id === productSelect.value);
  const previousSize = sizeSelect.value;
  sizeSelect.innerHTML = product ? product.lines.map((line, index) =>
    `<option value="${index}">${window.esc(line.size)} · Available ${window.fmt(window.availableQty(product, line))} ${window.esc(line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS"))}</option>`
  ).join("") : "";
  if (product && product.lines[Number(previousSize)]) sizeSelect.value = previousSize;
  const index = Number(sizeSelect.value);
  const line = product?.lines[index];
  hint.textContent = line
    ? `Available to sell: ${window.fmt(window.availableQty(product, line))} ${line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS")}`
    : "Select a product and size";
}

function initializeOutwardItemRows() {
  document.querySelectorAll("#outwardItems .outward-item").forEach(row => {
    const productSelect = row.querySelector(".outward-product");
    const sizeSelect = row.querySelector(".outward-size");
    productSelect.addEventListener("change", () => updateOutwardItemRow(row));
    sizeSelect.addEventListener("change", () => updateOutwardItemRow(row));
    updateOutwardItemRow(row);
  });
}

function applyPageAccess(page) {
  const scope = pageScope(page);
  const gateMap = {
    inward: ["inwardGate", "inwardContent"],
    outward: ["outGate", "outContent"],
    import: ["importGate", "importContent"],
    export: ["exportGate", "exportContent"],
    admin: ["adminGate", "adminContent"]
  };
  const pair = gateMap[page];
  if (!pair) return;
  const gate = document.getElementById(pair[0]);
  const content = document.getElementById(pair[1]);
  if (!gate || !content) throw new Error(`Missing access-gate markup for ${page}.`);
  const permitted = allowed(scope);
  gate.classList.toggle("hidden", permitted);
  content.classList.toggle("hidden", !permitted);
  if (page === "admin" && permitted) {
    const isMainAdmin = serverCompanyId === "main";
    document.getElementById("companyOverviewCard")?.classList.toggle("hidden", !isMainAdmin);
    document.getElementById("createCompanyCard")?.classList.toggle("hidden", !isMainAdmin);
    document.getElementById("companyAccessCard")?.classList.toggle("hidden", !isMainAdmin);
    document.getElementById("companyBackupCard")?.classList.toggle("hidden", !isMainAdmin);
    if (isMainAdmin) {
      loadCompanyOverview();
      loadCompanyAccess();
    }
  }
}

function setCurrentPage(page) {
  sessionStorage.setItem("rt_server_page", page);
  document.querySelectorAll(".page").forEach(node => node.classList.toggle("hidden", node.id !== page));
  document.querySelectorAll(".nav button").forEach(button => button.classList.toggle("active", button.dataset.page === page));
  applyPageAccess(page);
  if (page === "inventory") window.renderInventory();
  if (page === "inward") window.renderManage();
  if (page === "outward") window.renderHistory();
  if (page === "inventoryUpdate") window.loadInventoryUpdate();
  syncLatestState(page);
}

function renderInventoryUpdateRows() {
  const body = document.getElementById("inventoryUpdateBody");
  const empty = document.getElementById("inventoryUpdateEmpty");
  const toggle = document.getElementById("inventoryUpdateSingleToggle");
  const productSelect = document.getElementById("inventoryUpdateProduct");
  const selectedProductId = toggle.checked ? productSelect.value : "";
  const items = selectedProductId
    ? inventoryUpdateItems.filter(item => item.productId === selectedProductId)
    : inventoryUpdateItems;
  body.innerHTML = items.map(item => `<tr>
    <td>${window.esc(item.category)}</td>
    <td><strong>${window.esc(item.code)}</strong>${item.productName ? `<div class="muted small">${window.esc(item.productName)}</div>` : ""}</td>
    <td>${window.esc(item.size)}</td>
    <td class="mono">${window.fmt(item.openingQty)} ${window.esc(item.unit)}</td>
    <td class="mono">${window.fmt(item.inwardQty)} ${window.esc(item.unit)}</td>
    <td class="mono">${window.fmt(item.adjustmentQty)} ${window.esc(item.unit)}</td>
    <td class="mono">${window.fmt(item.outwardQty)} ${window.esc(item.unit)}</td>
    <td class="mono"><strong>${window.fmt(item.currentQty)} ${window.esc(item.unit)}</strong></td>
  </tr>`).join("");
  empty.classList.toggle("hidden", items.length > 0);
  if (selectedProductId && !items.length) empty.textContent = "No stock lines for the selected product.";
  else empty.textContent = "No inventory records to show.";
}

function initializeInventoryUpdateControls() {
  const toggle = document.getElementById("inventoryUpdateSingleToggle");
  const productSelect = document.getElementById("inventoryUpdateProduct");
  toggle.checked = sessionStorage.getItem("rt_inventory_update_single") === "true";
  productSelect.classList.toggle("hidden", !toggle.checked);
  toggle.addEventListener("change", () => {
    sessionStorage.setItem("rt_inventory_update_single", String(toggle.checked));
    if (toggle.checked && !productSelect.value && productSelect.options.length > 1) {
      productSelect.selectedIndex = 1;
    }
    sessionStorage.setItem("rt_inventory_update_product", productSelect.value);
    productSelect.classList.toggle("hidden", !toggle.checked);
    renderInventoryUpdateRows();
  });
  productSelect.addEventListener("change", () => {
    sessionStorage.setItem("rt_inventory_update_product", productSelect.value);
    renderInventoryUpdateRows();
  });
}

function syncLatestState(page) {
  if (stateSyncPromise) return stateSyncPromise;
  stateSyncPromise = (async () => {
    try {
      const state = await api("/api/state");
      if (stateMatchesCache(state)) return false;
      cacheState(state);
      sessionStorage.setItem("rt_server_page", page);
      sessionStorage.setItem("rt_server_filter", JSON.stringify({
        category: document.getElementById("catFilter")?.value || "",
        search: document.getElementById("search")?.value || ""
      }));
      sessionStorage.setItem("rt_server_flash", JSON.stringify({
        message: "Inventory changed in another session. Latest data is synced; review stock and retry.",
        isError: false
      }));
      location.reload();
      return true;
    } catch (error) {
      if (error.status === 401) showLogin();
      showNotice(`Could not sync latest inventory; no action was submitted. ${error.message}`, true);
      return true;
    } finally {
      stateSyncPromise = null;
    }
  })();
  return stateSyncPromise;
}

window.loadInventoryUpdate = async function () {
  const error = document.getElementById("inventoryUpdateError");
  error.classList.add("hidden");
  try {
    const report = await api("/api/inventory-report");
    inventoryUpdateItems = report.items;
    const productSelect = document.getElementById("inventoryUpdateProduct");
    const selectedProductId = sessionStorage.getItem("rt_inventory_update_product") || productSelect.value;
    const uniqueProducts = [...new Map(report.items.map(item => [item.productId, item])).values()];
    productSelect.innerHTML = '<option value="">Select a product</option>' + uniqueProducts.map(item =>
      `<option value="${window.esc(item.productId)}">${window.esc(item.code)} · ${window.esc(item.category)}${item.productName ? ` · ${window.esc(item.productName)}` : ""}</option>`
    ).join("");
    if (uniqueProducts.some(item => item.productId === selectedProductId)) {
      productSelect.value = selectedProductId;
    } else if (uniqueProducts.length) {
      productSelect.value = uniqueProducts[0].productId;
    }
    sessionStorage.setItem("rt_inventory_update_product", productSelect.value);
    productSelect.classList.toggle("hidden", !document.getElementById("inventoryUpdateSingleToggle").checked);
    renderInventoryUpdateRows();
  } catch (loadError) {
    document.getElementById("inventoryUpdateBody").innerHTML = "";
    error.textContent = `Could not load inventory report: ${loadError.message}`;
    error.classList.remove("hidden");
  }
};

async function refreshAfterAction(message, isError = false) {
  try {
    const state = await api("/api/state");
    cacheState(state);
    if (message) sessionStorage.setItem("rt_server_flash", JSON.stringify({ message, isError }));
    location.reload();
  } catch (error) {
    if (error.status === 401) showLogin();
    showNotice(error.message, true);
  }
}

async function runAction(action, data) {
  const currentPage = document.querySelector(".page:not(.hidden)")?.id || "inventory";
  const category = document.getElementById("catFilter")?.value || "";
  const search = document.getElementById("search")?.value || "";
  try {
    if (await syncLatestState(currentPage)) return;
    const result = await api("/api/action", {
      method: "POST",
      body: JSON.stringify({ action, data })
    });
    cacheState(result.state);
    sessionStorage.setItem("rt_server_page", currentPage);
    sessionStorage.setItem("rt_server_filter", JSON.stringify({ category, search }));
    sessionStorage.setItem("rt_server_flash", JSON.stringify({ message: result.message || "Saved.", isError: false }));
    location.reload();
  } catch (error) {
    await refreshAfterAction(error.message, true);
  }
}

async function unlockScope(scope, password, adminId = "") {
  try {
    const result = await api("/api/unlock", {
      method: "POST",
      body: JSON.stringify({ scope, password, adminId })
    });
    serverScopes = result.scopes;
    serverCompanyId = result.companyId || serverCompanyId;
    const state = await api("/api/state");
    cacheState(state);
    sessionStorage.setItem("rt_server_page", ({ inward: "inward", outward: "outward", import: "import", export: "export", admin: "admin" })[scope] || "inventory");
    sessionStorage.removeItem("rt_server_flash");
    location.reload();
  } catch (error) {
    const field = ({ inward: "inwardMsg", outward: "outMsg", import: "importGateMsg", export: "exportGateMsg", admin: "adminLoginMsg" })[scope];
    if (field) document.getElementById(field).innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
    else showNotice(error.message, true);
  }
}

function addRestoreControls() {
  const backupButton = [...document.querySelectorAll("#adminContent button")].find(button => button.textContent.includes("Download local backup"));
  if (!backupButton || document.getElementById("restoreBackupFile")) return;
  const holder = backupButton.parentElement;
  const input = document.createElement("input");
  input.id = "restoreBackupFile";
  input.type = "file";
  input.accept = ".json,application/json";
  input.className = "hidden";
  const restoreButton = document.createElement("button");
  restoreButton.className = "btn light";
  restoreButton.type = "button";
  restoreButton.textContent = "Restore backup";
  restoreButton.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const backup = JSON.parse(await file.text());
      if (!confirm("Restore this backup? Current server data will be replaced.")) {
        input.value = "";
        return;
      }
      const result = await api("/api/restore", {
        method: "POST",
        body: JSON.stringify({ backup })
      });
      cacheState(result.state);
      sessionStorage.setItem("rt_server_flash", JSON.stringify({ message: result.message, isError: false }));
      location.reload();
    } catch (error) {
      showNotice(`Backup restore failed: ${error.message}`, true);
    } finally {
      input.value = "";
    }
  });
  holder.append(input, restoreButton);
}

function installLegacyHandlers() {
  const legacySaveProduct = window.saveProduct;
  window.saveProduct = function () {
    const previousProducts = JSON.parse(JSON.stringify(products));
    const code = document.getElementById("pCode").value.trim();
    const editingId = document.getElementById("editId").value;
    const before = products.map(item => item.id);
    const category = document.getElementById("pCategory").value === "CUSTOM"
      ? document.getElementById("pCustomCategory").value.trim()
      : document.getElementById("pCategory").value;
    if (!code || !category) {
      alert("Product code and category are required.");
      return;
    }
    legacySaveProduct();
    const product = products.find(item => item.code === code);
    const duplicate = !editingId && product && (before.includes(product.id) || before.some(id =>
      products.find(item => item.id === id)?.code.toLowerCase() === code.toLowerCase()));
    if (!product || duplicate) {
      products = previousProducts;
      sessionStorage.setItem("rt_products", JSON.stringify(previousProducts));
      return;
    }
    const submittedProduct = JSON.parse(JSON.stringify(product));
    products = previousProducts;
    sessionStorage.setItem("rt_products", JSON.stringify(previousProducts));
    runAction("product-save", { product: submittedProduct });
  };

  window.deleteProduct = async function (id) {
    const product = products.find(item => item.id === id);
    if (!product) return;
    const backdrop = document.createElement("div");
    backdrop.className = "modalback";
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="deleteProductTitle">
        <h2 id="deleteProductTitle">Confirm inventory deletion</h2>
        <p>Delete <strong>${window.esc(product.code)}</strong>? Current stock will be removed; transaction history will be kept.</p>
        <label for="deleteInwardPassword">COMPANY INWARD / EDIT PASSWORD</label>
        <input id="deleteInwardPassword" type="password" autocomplete="current-password" placeholder="Enter this company's Inward password">
        <div id="deleteProductError" class="notice error hidden" role="alert"></div>
        <div class="actions" style="margin-top:14px">
          <button type="button" class="btn danger" id="confirmProductDelete">Delete inventory</button>
          <button type="button" class="btn light" id="cancelProductDelete">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    const passwordInput = backdrop.querySelector("#deleteInwardPassword");
    const error = backdrop.querySelector("#deleteProductError");
    const deleteButton = backdrop.querySelector("#confirmProductDelete");
    const cancelButton = backdrop.querySelector("#cancelProductDelete");
    passwordInput.focus();
    cancelButton.addEventListener("click", () => backdrop.remove());
    deleteButton.addEventListener("click", () => {
      if (!passwordInput.value) {
        error.textContent = "Enter this company's Inward/Edit password to delete inventory.";
        error.classList.remove("hidden");
        passwordInput.focus();
        return;
      }
      const inwardPassword = passwordInput.value;
      backdrop.remove();
      runAction("product-delete", { id, inwardPassword });
    });
    passwordInput.addEventListener("keydown", event => {
      if (event.key === "Enter") deleteButton.click();
      if (event.key === "Escape") backdrop.remove();
    });
  };

  window.recordInward = function () {
    const product = products.find(item => item.id === document.getElementById("inProduct").value);
    const index = Number(document.getElementById("inSize").value);
    const line = product?.lines[index];
    const qty = Number(document.getElementById("inQty").value);
    if (!line || !(qty > 0)) return alert("Select a product and enter a valid quantity.");
    runAction("inward", {
      productId: product.id,
      size: line.size,
      qty,
      date: document.getElementById("inDate").value,
      name: window.productName(product)
    });
  };

  window.recordOutward = function () {
    const customer = document.getElementById("customerName").value.trim();
    const phone = document.getElementById("customerPhone").value.trim();
    const employeeName = document.getElementById("outEmployeeName").value.trim();
    if (!customer || !phone || !employeeName) return alert("Enter customer name, phone number, and employee name.");
    const items = [...document.querySelectorAll("#outwardItems .outward-item")].map(row => {
      const product = products.find(item => item.id === row.querySelector(".outward-product").value);
      const index = Number(row.querySelector(".outward-size").value);
      const line = product?.lines[index];
      const qty = Number(row.querySelector(".outward-qty").value);
      return product && line && qty > 0
        ? { productId: product.id, size: line.size, qty, name: window.productName(product) }
        : null;
    });
    if (items.some(item => item === null)) {
      return alert("Select a valid product and size, and enter a positive quantity for every item.");
    }
    runAction("outward", {
      items,
      customer,
      phone,
      employeeName,
      date: document.getElementById("outDate").value
    });
  };

  window.addOutwardItem = function () {
    if (document.querySelectorAll("#outwardItems .outward-item").length >= 100) {
      alert("A sale can contain at most 100 items.");
      return;
    }
    const row = document.createElement("div");
    row.className = "grid outward-item";
    row.innerHTML = `
      <div class="field"><label>PRODUCT</label><select class="outward-product"></select></div>
      <div class="field"><label>SIZE / STOCK LINE</label><select class="outward-size"></select></div>
      <div class="field"><label>QUANTITY SOLD</label><input class="outward-qty" type="number" min="0.001" step="any" placeholder="Quantity"></div>
      <div class="field"><label>AVAILABLE</label><span class="outward-available muted small">Select a product and size</span></div>
      <div class="field"><label>&nbsp;</label><button class="btn light outward-remove" type="button">Remove item</button></div>`;
    const productSelect = row.querySelector(".outward-product");
    productSelect.innerHTML = document.getElementById("outProduct").innerHTML;
    productSelect.value = document.getElementById("outProduct").value;
    row.querySelector(".outward-remove").addEventListener("click", () => row.remove());
    document.getElementById("outwardItems").appendChild(row);
    productSelect.addEventListener("change", () => updateOutwardItemRow(row));
    row.querySelector(".outward-size").addEventListener("change", () => updateOutwardItemRow(row));
    updateOutwardItemRow(row);
  };

  window.addHold = function () {
    const product = products.find(item => item.id === activeHoldProductId);
    const index = Number(document.getElementById("holdSize").value);
    const line = product?.lines[index];
    const qty = Number(document.getElementById("holdQty").value);
    const salesperson = document.getElementById("holdSalesperson").value.trim();
    const customer = document.getElementById("holdCustomer").value.trim();
    if (!line || !(qty > 0)) return alert("Select a size and enter a valid hold quantity.");
    if (!salesperson || !customer) return alert("Enter both salesperson name and customer name.");
    runAction("hold-add", {
      productId: product.id,
      size: line.size,
      qty,
      salesperson,
      customer,
      date: new Date().toISOString().slice(0, 10)
    });
  };

  window.renderHoldList = function () {
    const product = products.find(item => item.id === activeHoldProductId);
    if (!product) {
      document.getElementById("holdList").textContent = "Product not found.";
      return;
    }
    const rows = holds.filter(hold => hold.productId === product.id);
    document.getElementById("holdList").innerHTML = rows.length ? rows.map(hold => {
      const line = product.lines.find(item => String(item.size) === String(hold.size));
      const unit = line?.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS");
      const status = hold.soldDate
        ? `Sold${hold.soldBy ? ` by ${window.esc(hold.soldBy)}` : ""} · ${window.esc(hold.soldDate)}`
        : hold.active === false
          ? `Released${hold.releasedDate ? ` · ${window.esc(hold.releasedDate)}` : ""}`
          : `Active hold${hold.date ? ` · ${window.esc(hold.date)}` : ""}`;
      const actions = hold.active === false ? "" : `
        ${allowed("outward") ? `<button class="btn green" type="button" data-hold-action="sell" data-hold-id="${window.esc(hold.id)}">Sell</button>` : ""}
        <button class="btn light" type="button" data-hold-action="release" data-hold-id="${window.esc(hold.id)}">Release</button>`;
      return `<div class="row between" style="padding:9px 0;border-bottom:1px solid var(--line);gap:8px">
        <div><b>${window.esc(hold.size)}</b> · ${window.fmt(hold.qty)} ${window.esc(unit)}
          <div class="muted">Salesperson: ${window.esc(hold.salesperson)} · Sold to: ${window.esc(hold.customer)}</div>
          <div class="muted">${status}</div></div>
        <div class="actions">${actions}</div></div>`;
    }).join("") : "No holds recorded for this product yet.";
  };

  window.openHoldSale = function (holdId) {
    const hold = holds.find(item => item.id === holdId && item.active !== false);
    if (!hold) return showNotice("This hold is no longer active. Refresh the inventory and try again.", true);
    activeHoldSaleId = holdId;
    document.getElementById("holdSaleInfo").textContent =
      `${hold.code} · ${hold.size} · ${window.fmt(hold.qty)} held for ${hold.customer}`;
    document.getElementById("holdSaleEmployee").value = "";
    document.getElementById("holdSalePhone").value = "";
    document.getElementById("holdSaleError").classList.add("hidden");
    document.getElementById("holdSaleModal").classList.remove("hidden");
    document.getElementById("holdSaleEmployee").focus();
  };

  window.closeHoldSale = function () {
    document.getElementById("holdSaleModal").classList.add("hidden");
    document.getElementById("holdSaleError").classList.add("hidden");
    activeHoldSaleId = null;
  };

  window.submitHoldSale = function () {
    const employeeName = document.getElementById("holdSaleEmployee").value.trim();
    if (!employeeName) {
      const error = document.getElementById("holdSaleError");
      error.textContent = "Enter the employee name to record this sale.";
      error.classList.remove("hidden");
      document.getElementById("holdSaleEmployee").focus();
      return;
    }
    if (!activeHoldSaleId) return showNotice("No active hold selected.", true);
    const id = activeHoldSaleId;
    const phone = document.getElementById("holdSalePhone").value.trim();
    window.closeHoldSale();
    runAction("hold-sell", {
      id,
      employeeName,
      phone,
      date: new Date().toISOString().slice(0, 10)
    });
  };

  window.releaseHold = function (id) {
    if (!confirm("Release this hold and make its quantity available again?")) return;
    runAction("hold-release", { id, date: new Date().toISOString().slice(0, 10) });
  };

  document.addEventListener("click", event => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('[data-hold-action="sell"]');
    if (button?.dataset.holdId) window.openHoldSale(button.dataset.holdId);
  });

  const legacyApplyImport = window.applyImport;
  window.applyImport = function () {
    const selected = document.querySelectorAll("#importPreview input[type=checkbox]:checked");
    if (!selected.length) return alert("Select at least one row.");
    const previousProducts = JSON.parse(JSON.stringify(products));
    legacyApplyImport();
    const importedProducts = JSON.parse(JSON.stringify(products));
    products = previousProducts;
    sessionStorage.setItem("rt_products", JSON.stringify(previousProducts));
    runAction("import", { products: importedProducts });
  };

  window.unlock = function (which) {
    const map = { inward: "inwardPass", outward: "outPass", import: "importPass", export: "exportPass" };
    const input = document.getElementById(map[which]);
    return unlockScope(which, input.value);
  };

  window.adminLogin = function () {
    return unlockScope("admin", document.getElementById("adminPass").value, document.getElementById("adminId").value);
  };

  window.savePasswords = async function () {
    const body = {
      inward: document.getElementById("newP1").value,
      outward: document.getElementById("newP2").value,
      import: document.getElementById("newP3").value,
      export: document.getElementById("newP4").value
    };
    try {
      const result = await api("/api/credentials", { method: "POST", body: JSON.stringify(body) });
      sessionStorage.clear();
      sessionStorage.setItem("rt_server_flash", JSON.stringify({
        message: `${result.message} Sign in again with your new credentials.`,
        isError: false
      }));
      location.reload();
    } catch (error) {
      showNotice(error.message, true);
    }
  };

  window.saveAdmin = async function () {
    const body = {
      adminId: document.getElementById("newAdminId").value.trim(),
      admin: document.getElementById("newAdminPass").value
    };
    if (!body.adminId || !body.admin) {
      showNotice("Enter both the new admin ID and a new password.", true);
      return;
    }
    try {
      const result = await api("/api/credentials", { method: "POST", body: JSON.stringify(body) });
      sessionStorage.clear();
      sessionStorage.setItem("rt_server_flash", JSON.stringify({
        message: `${result.message} Sign in again with your new credentials.`,
        isError: false
      }));
      location.reload();
    } catch (error) {
      showNotice(error.message, true);
    }
  };

  window.exportCsv = async function (all = false) {
    const params = new URLSearchParams({
      all: String(all),
      category: document.getElementById("expCategory").value,
      brand: document.getElementById("expBrand").value,
      code: document.getElementById("expCode").value,
      thickness: document.getElementById("expThickness").value,
      colour: document.getElementById("expColour").value,
      search: document.getElementById("expSearch").value
    });
    try {
      const response = await api(`/api/export.csv?${params}`);
      const blob = await response.blob();
      const link = document.createElement("a");
      const objectUrl = URL.createObjectURL(blob);
      link.href = objectUrl;
      link.download = "stock_export.csv";
      link.click();
      URL.revokeObjectURL(objectUrl);
      showNotice("Stock CSV exported.");
    } catch (error) {
      showNotice(error.message, true);
    }
  };

  window.downloadCompanyBackup = async function () {
    const companyId = document.getElementById("backupCompanySelect").value;
    const company = adminCompanies.find(item => item.id === companyId);
    const format = document.getElementById("backupFormatSelect").value;
    const message = document.getElementById("companyBackupMsg");
    let printWindow = null;
    try {
      if (!company) throw new Error("Select a company first.");
      const safeName = company.name.toLocaleLowerCase().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
      if (format === "pdf") {
        printWindow = window.open("", "_blank");
        if (!printWindow) throw new Error("Allow pop-ups to print or save this inventory as PDF.");
      }
      if (format === "xlsx") {
        const response = await api(`/api/backup.xlsx?companyId=${encodeURIComponent(companyId)}`);
        const blob = await response.blob();
        const link = document.createElement("a");
        const objectUrl = URL.createObjectURL(blob);
        link.href = objectUrl;
        link.download = `${safeName || "company"}_inventory.xlsx`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        message.innerHTML = `<div class="notice success">${window.esc(company.name)} inventory downloaded as Excel.</div>`;
        return;
      }
      const backup = await api(`/api/backup?companyId=${encodeURIComponent(companyId)}`);
      if (format === "json") {
        const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" });
        const link = document.createElement("a");
        const objectUrl = URL.createObjectURL(blob);
        link.href = objectUrl;
        link.download = `${safeName || "company"}_stock_backup.json`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        message.innerHTML = `<div class="notice success">${window.esc(company.name)} full JSON backup downloaded.</div>`;
        return;
      }
      const headers = ["Code", "Category", "Thickness", "Brand", "Coating", "Colour", "Size", "Quantity", "Unit", "Description"];
      const rows = backup.products.flatMap(product => product.lines.map(line => [
        product.code,
        product.category,
        product.thickness,
        product.brand,
        product.coating,
        product.colour,
        line.size,
        line.qty,
        line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS"),
        product.miscDesc || ""
      ]));
      if (format === "csv") {
        const csvCell = value => {
          let text = String(value ?? "");
          if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
          return `"${text.replace(/"/g, '""')}"`;
        };
        const blob = new Blob(["\ufeff", [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n")], {
          type: "text/csv;charset=utf-8"
        });
        const link = document.createElement("a");
        const objectUrl = URL.createObjectURL(blob);
        link.href = objectUrl;
        link.download = `${safeName || "company"}_inventory.csv`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        message.innerHTML = `<div class="notice success">${window.esc(company.name)} inventory downloaded as CSV.</div>`;
        return;
      }
      const htmlRows = rows.map(row =>
        `<tr>${row.map(cell => `<td>${window.esc(cell)}</td>`).join("")}</tr>`
      ).join("");
      printWindow.document.open();
      printWindow.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${window.esc(company.name)} inventory</title><style>
        @page{size:landscape;margin:12mm}body{font:12px Arial,sans-serif;color:#172033}h1{font-size:20px}
        table{width:100%;border-collapse:collapse;font-size:10px}th,td{border:1px solid #bbb;padding:5px;text-align:left}
        th{background:#edf1f6}thead{display:table-header-group}tr{break-inside:avoid}
      </style></head><body><h1>${window.esc(company.name)} — Inventory</h1>
      <p>Generated ${window.esc(new Date().toLocaleString())}</p><table><thead><tr>${headers.map(header => `<th>${window.esc(header)}</th>`).join("")}</tr></thead>
      <tbody>${htmlRows || `<tr><td colspan="${headers.length}">No inventory records.</td></tr>`}</tbody></table>
      <script>window.addEventListener("load",()=>setTimeout(()=>window.print(),300));</script></body></html>`);
      printWindow.document.close();
      message.innerHTML = `<div class="notice success">${window.esc(company.name)} inventory is ready to print or save as PDF.</div>`;
    } catch (error) {
      if (printWindow && !printWindow.closed) printWindow.close();
      message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
    }
  };

  window.restoreCompanyBackup = async function () {
    const companyId = document.getElementById("backupCompanySelect").value;
    const company = adminCompanies.find(item => item.id === companyId);
    const fileInput = document.getElementById("companyRestoreFile");
    const file = fileInput.files?.[0];
    const message = document.getElementById("companyBackupMsg");
    try {
      if (!company) throw new Error("Select a company first.");
      if (!file) throw new Error("Choose a backup JSON file.");
      const backup = JSON.parse(await file.text());
      if (!confirm(`Restore ${company.name} from this backup? This replaces that company's inventory and transaction history.`)) {
        return;
      }
      const result = await api("/api/restore", {
        method: "POST",
        body: JSON.stringify({ companyId, backup })
      });
      if (companyId === serverCompanyId) cacheState(result.state);
      fileInput.value = "";
      message.innerHTML = `<div class="notice success">${window.esc(result.message)} Restored company: ${window.esc(company.name)}.</div>`;
      await loadCompanyOverview();
    } catch (error) {
      message.innerHTML = `<div class="notice error">${window.esc(error.message)}</div>`;
    }
  };

  const legacyRenderInventory = window.renderInventory;
  window.renderInventory = function () {
    legacyRenderInventory();
    if (!allowed("outward") && !allowed("inward")) {
      document.querySelectorAll("#inventoryBody button").forEach(button => button.classList.add("hidden"));
    }
  };

  window.openHoldManager = function (id) {
    if (!allowed("outward") && !allowed("inward")) {
      showNotice("Sign in with Selling or Inward/Edit access to manage holds.", true);
      return;
    }
    const product = products.find(item => item.id === id);
    if (!product) return;
    activeHoldProductId = id;
    document.getElementById("holdModalTitle").textContent = `Manage holds · ${product.code}`;
    document.getElementById("holdProductInfo").textContent = window.productName(product);
    document.getElementById("holdSize").innerHTML = product.lines.map((line, index) =>
      `<option value="${index}">${window.esc(line.size)} · Available ${window.fmt(window.availableQty(product, line))} ${window.esc(line.unit || (product.kind === "coil" ? "KG" : product.kind === "misc" ? product.miscUnit || "PCS" : "PCS"))}</option>`
    ).join("");
    ["holdQty", "holdSalesperson", "holdCustomer"].forEach(id => document.getElementById(id).value = "");
    document.getElementById("holdFormMsg").textContent = "";
    window.renderHoldList();
    document.getElementById("holdModal").classList.remove("hidden");
  };

  window.showPage = setCurrentPage;
}

async function startServerApp() {
  try {
    const session = await api("/api/session");
    if (!session.authenticated) {
      showLogin();
      return;
    }
    serverScopes = session.scopes;
    serverCompanyId = session.companyId || "main";
    const state = await api("/api/state");
    if (sessionStorage.getItem("rt_server_ready") !== "1" || !stateMatchesCache(state)) {
      cacheState(state);
      location.reload();
      return;
    }
    installLegacyHandlers();
    window.__legacyInit();
    window.toggleProductFields();
    initializeOutwardItemRows();
    initializeInventoryUpdateControls();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) syncLatestState(document.querySelector(".page:not(.hidden)")?.id || "inventory");
    });

    const filter = JSON.parse(sessionStorage.getItem("rt_server_filter") || "{}");
    if (filter.search) document.getElementById("search").value = filter.search;
    if (filter.category && [...document.getElementById("catFilter").options].some(option => option.value === filter.category)) {
      document.getElementById("catFilter").value = filter.category;
    }
    const page = sessionStorage.getItem("rt_server_page") || "inventory";
    setCurrentPage(document.getElementById(page) ? page : "inventory");
    addRestoreControls();

    const flash = JSON.parse(sessionStorage.getItem("rt_server_flash") || "null");
    if (flash) {
      sessionStorage.removeItem("rt_server_flash");
      showNotice(flash.message, flash.isError);
    }

    const signOut = document.createElement("button");
    signOut.type = "button";
    signOut.className = "btn light";
    signOut.textContent = "Sign out";
    signOut.style.marginLeft = "auto";
    signOut.addEventListener("click", async () => {
      try {
        await api("/api/logout", { method: "POST", body: "{}" });
        sessionStorage.clear();
        location.reload();
      } catch (error) {
        showNotice(`Could not sign out: ${error.message}`, true);
      }
    });
    document.querySelector("header").appendChild(signOut);
  } catch (error) {
    if (error.status === 401) {
      showLogin();
      return;
    }
    showNotice(`Could not load the stock app: ${error.message}`, true);
  }
}

startServerApp();
