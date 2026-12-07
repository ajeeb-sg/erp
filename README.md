# ServeGas ERP

Single-file browser ERP for Servegas Solutions: assignments ("Assigned to me" / "Assigned by me"), meetings, operations, enquiries, quotations, email allocation, and Zoho Books / Zoho Mail links.

## Files

| Path | What it is |
|---|---|
| `index.html` | The whole app (latest version, previously `ServeGas_ERP_TEST(12).html`). |
| `_redirects` | Hosting rules (Netlify-style) that proxy `/zoho/<region>/*` to Zoho APIs so the browser avoids CORS errors. |
| `docs/Zoho-Mail-Setup-Guide.md` | Steps to connect Zoho Mail (Malayalam). |
| `docs/test-steps/` | Test steps used for versions 7, 8, 10 and 11 (Malayalam). |

## Run

Open `index.html` in Chrome, or deploy this folder to a static host (e.g. Netlify) so `_redirects` takes effect.

Temporary passwords must be changed at first sign-in.
