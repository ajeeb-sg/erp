# ServeGas ERP

Single-file browser ERP for Servegas Solutions: assignments ("Assigned to me" / "Assigned by me"), meetings, operations, enquiries, quotations, email allocation, and Zoho Books / Zoho Mail links.

## Files

| Path | What it is |
|---|---|
| `index.html` | The whole app (latest version, previously `ServeGas_ERP_TEST(12).html`). |
| `_redirects` | Hosting rules (Netlify-style) that proxy `/zoho/<region>/*` to Zoho APIs so the browser avoids CORS errors. |
| `docs/Zoho-Mail-Setup-Guide.md` | Steps to connect Zoho Mail (Malayalam). |
| `docs/test-steps/` | Test steps used for versions 7, 8, 10 and 11 (Malayalam). |
| `server/` | The central server (Node.js 22.13+, no npm packages, SQLite database file). |
| `docs/Server-Setup.md` | How to host the server, connect Microsoft 365 and move test data (Malayalam). |
| `render.yaml` | One-click hosting on Render. |

## Run

**Shared, multi-computer (real use):** `npm start`, then open `http://localhost:3000`. All staff share one database. See `docs/Server-Setup.md`.

**Single-browser test version:** open `index.html` directly (or from a static host such as Netlify). With no ERP server answering, the page falls back to its built-in browser test backend.

`npm test` runs the server checks.

Temporary passwords must be changed at first sign-in.
