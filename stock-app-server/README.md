# Stock List server app

This is a separate server-backed version of the existing stock page. The original HTML file and its visual design remain unchanged. The server serves a sanitized copy of that page, while stock data is stored in SQLite and access passwords are checked server-side.

## Requirements

- Node.js 24 LTS (Node 22.13 or newer also supports the built-in SQLite module)
- HTTPS in production; use a reverse proxy such as Caddy or Nginx

No npm packages are required.

## First run on Windows

1. Keep `Stock list - Holds.html` next to the `stock-app-server` folder. This is the original version and is also used to create the rollback copy.
2. In PowerShell, open this folder:

   ```powershell
   Set-Location "C:\Users\Acer\Documents\website inventory\stock-app-server"
   Copy-Item .env.example .env
   ```

3. Edit `.env`. Set a unique `ADMIN_ID` and fill all five blank passwords with unique values of at least 12 characters. Do not share or commit `.env`.
4. Start the server:

   ```powershell
   npm run check
   npm start
   ```

5. On the same computer, open `http://127.0.0.1:3000`. To reach it from the public internet, put it behind HTTPS and configure your VPS firewall/reverse proxy. Do not expose the app over plain HTTP.

On startup, `prepare-template.js` creates `template.html` with the old embedded passwords removed and creates `..\rollback\Stock list - Holds.html` as an untouched recovery copy. It never overwrites either file once created.

## VPS settings

- Run the app as a non-administrator service.
- Set `HOST=127.0.0.1` when using a reverse proxy on the same VPS.
- Set `COOKIE_SECURE=true` when the public site is served over HTTPS.
- Keep `.env`, the SQLite database, and backup files out of the web root and source control.
- Persist the `data` folder when redeploying; that folder contains the stock database.
- Use a persistent VPS disk. Temporary/container-only storage can be erased during redeployment.
- Keep the reverse proxy in front of this Node process; do not make the Node port publicly reachable without TLS.

## Data and access

- First startup requires `ADMIN_ID` and all five access passwords. Each page access group is checked by the server.
- Multiple companies are supported. The main administrator can create companies and sees the cross-company dashboard.
- Every company has a separate SQLite `company_state` record and independent employee login, inward, selling, import, and export passwords.
- Main Admin can change each company's employee login ID/password and inward, selling, import, and export passwords from Admin Control → Company login & access passwords.
- Company names can also be edited in that Admin Control panel; `.env` `COMPANY_NAME` is only used to name a newly initialized main company.
- Parent Admin credentials are configured by `ADMIN_ID` and `ADMIN_PASSWORD` in `.env`; restart the server after changing them.
- A full company or Admin login starts a fresh browser session rather than inheriting another account's access. Page-password unlocks add access only to the currently signed-in company's session; sessions on other computers remain independent.
- Company admins and non-admin staff can only use their selected company's data. They cannot query or restore another company's inventory.
- Main Admin can select a company in Admin Control and export inventory as editable CSV/Excel or printable PDF. JSON is the full company backup, including inventory and transaction history, and is the format accepted for restoring; restore validates the company ID and does not change credentials.
- Deleted products move to a company-scoped recycle bin for 30 days. Main Admin can restore them to the same company or permanently delete a recovery snapshot sooner. Automatic expiry also removes snapshots after 30 days; separate transaction history is retained.
- Product edits and inward stock require Inward/Edit access; sales and holds require Selling access; CSV import/export and admin actions have their own permissions.
- A single sale can include multiple products or sizes for one customer and records the employee name. Active holds can be released with Inward/Edit or Selling access, or sold directly with Selling access; a direct hold sale deducts the held quantity once, marks the hold sold, and appears in the inventory movement report.
- Sheet stock (including Mini Corrugated Sheet, Crimped Sheet, and Heritage Sheet Mach) is recorded by size in PCS. Custom categories use the miscellaneous quantity and unit fields.
- The Inventory Update page shows category-wise opening estimate, inward received, signed stock adjustments, outward/sold, and present stock; its toggle filters to one selected product. Product quantity edits and deletions are logged as adjustments going forward. Historical manual edits that were never logged cannot be reconstructed, so their opening estimate may be approximate.
- Changing any access password invalidates existing sessions; everyone must sign in again.
- Password hashes and sessions are stored in SQLite. The HTML sent to the browser contains no working default passwords.
- Browser storage is only a temporary tab cache; SQLite on the server is the source of truth.
- This starts with an empty database. It does not import data from the old browser's local storage.
- Store company JSON backups securely because they contain customer and stock information.

## Roll back to the old page

The original `Stock list - Holds.html` is not edited. Stop the Node service and open/host that original file to return to the previous version. The startup preparation step also makes an untouched copy at `..\rollback\Stock list - Holds.html`. The server database is separate and is not modified when switching back.

The original page is a browser-only prototype and is intentionally kept unchanged for rollback. Do not expose it publicly or rely on its browser-stored access settings for security; use the server app for shared or internet-facing use.

## Known boundaries

This is a single-server SQLite deployment, suitable for a small team and one VPS. Do not run multiple app instances against separate local disks and expect them to share stock. For multiple servers or higher availability, use a shared database such as PostgreSQL.
