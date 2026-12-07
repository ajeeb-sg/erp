# ServeGas ERP – സെർവർ സജ്ജീകരണം (Server setup)

ഇതുവരെ ERP-യിലെ ഡാറ്റ ഓരോ ബ്രൗസറിലും വെവ്വേറെയായിരുന്നു. ഇനി **ഒരു സെർവർ, ഒരു ഡാറ്റാബേസ്** – എല്ലാ കമ്പ്യൂട്ടറിലും എല്ലാവരും ഒരേ ഡാറ്റ കാണും. Fathima Asif-ന് ഒരു ജോലി കൊടുത്താൽ, Asif-ന്റെ കമ്പ്യൂട്ടറിൽ ഉടനെ കാണും; Asif status മാറ്റിയാൽ Fathima-ക്ക് ഉടനെ കാണും.

## എന്താണ് ഉള്ളത്

| ഫയൽ | എന്ത് |
|---|---|
| `index.html` | ERP പേജ് (മുമ്പത്തേതു തന്നെ). സെർവർ ഉണ്ടെങ്കിൽ സെർവർ ഉപയോഗിക്കും; ഇല്ലെങ്കിൽ (ഫയൽ നേരിട്ട് തുറന്നാൽ) പഴയ TEST VERSION ആയി പ്രവർത്തിക്കും. |
| `server/server.js` | സെർവർ: sign-in, ഡാറ്റ, ഫയലുകൾ, live update, backup. |
| `server/core.js` | ജോലി നിയമങ്ങൾ (ആര് എന്ത് കാണും, quotation approval, task lock). TEST VERSION-ലെ അതേ നിയമങ്ങൾ. |
| `server/mail.js` | Microsoft 365 mailbox വായിക്കുന്നത് (സെർവർ തന്നെ). |
| `render.yaml` | Render-ൽ ഒറ്റ ക്ലിക്കിൽ hosting. |

Node.js 22.13 അല്ലെങ്കിൽ പുതിയത് മാത്രം മതി. വേറെ ഒന്നും install ചെയ്യേണ്ട (npm packages ഇല്ല). ഡാറ്റാബേസ് ഒരു ഫയൽ ആണ് (`data/erp.sqlite`), attachments `data/files/` ൽ, ദിവസേനയുള്ള backup `data/backups/` ൽ (30 എണ്ണം സൂക്ഷിക്കും).

## വഴി 1 (ശുപാർശ): Render-ൽ hosting

1. render.com ൽ account തുറക്കുക (GitHub കൊണ്ട് sign in).
2. **New → Blueprint** → `ajeeb-sg/erp` തിരഞ്ഞെടുക്കുക → **Apply**. (`render.yaml` എല്ലാം സജ്ജമാക്കും: 5 GB disk, Qatar സമയം.)
3. Render → servegas-erp → **Environment** ൽ `INIT_ADMIN_PASSWORD` കാണാം. അതാണ് `gn` ന്റെ ആദ്യ password.
4. Render തരുന്ന `https://servegas-erp.onrender.com` തുറന്ന് `gn` ആയി sign in → പുതിയ password സെറ്റ് ചെയ്യുക.
5. (ഐച്ഛികം) സ്വന്തം വിലാസം: Render → Settings → Custom domain → `erp.servegas.qa`.

ചെലവ്: Starter plan + 5 GB disk (ഏകദേശം മാസം 8 USD). Disk ഇല്ലാത്ത free plan-ൽ restart ചെയ്യുമ്പോൾ ഡാറ്റ പോകും – അത് ഉപയോഗിക്കരുത്.

## വഴി 2: ഓഫീസിലെ ഒരു കമ്പ്യൂട്ടറിൽ

1. nodejs.org ൽ നിന്ന് Node.js **22 LTS** install ചെയ്യുക.
2. ഈ repository download ചെയ്യുക (GitHub → Code → Download ZIP) → unzip.
3. ആ folder-ൽ Command Prompt തുറന്ന്: `npm start`
4. അതേ കമ്പ്യൂട്ടറിൽ `http://localhost:3000`. ഓഫീസിലെ മറ്റു കമ്പ്യൂട്ടറുകളിൽ `http://<ആ കമ്പ്യൂട്ടറിന്റെ IP>:3000`.
5. ഓഫീസിന് പുറത്തുനിന്ന് https വേണമെങ്കിൽ Cloudflare Tunnel (സൗജന്യം) ഉപയോഗിക്കാം. ആ കമ്പ്യൂട്ടർ എപ്പോഴും ON ആയിരിക്കണം; `data` folder-ന്റെ backup വേറെ ഇടത്തേക്കും copy ചെയ്യുക.

## Settings (environment variables)

| പേര് | എന്ത് | Default |
|---|---|---|
| `PORT` | സെർവർ port | 3000 |
| `DATA_DIR` | ഡാറ്റാബേസ്, ഫയലുകൾ, backup എവിടെ | `./data` |
| `INIT_ADMIN_PASSWORD` | `gn` ന്റെ ആദ്യ password | Admin@123 |
| `INIT_STAFF_PASSWORD` | staff ന്റെ ആദ്യ / reset password | ServeGas@123 |
| `COMPANY_MAILBOX` | കമ്പനി mailbox | contact@servegas.qa |
| `M365_TENANT_ID`, `M365_CLIENT_ID`, `M365_CLIENT_SECRET` | Microsoft 365 app registration (താഴെ) | – |
| `SEED_DEMO=1` | ആദ്യ തുടക്കത്തിൽ DEMO emails ചേർക്കണോ | ഇല്ല |
| `FILE_MAX_MB` | ഒരു attachment-ന്റെ പരമാവധി വലിപ്പം | 25 |
| `TZ` | സമയ മേഖല | Asia/Qatar |

## Password സുരക്ഷ

- എല്ലാ account-ഉം ആദ്യ sign-in-ൽ **പുതിയ password സെറ്റ് ചെയ്യണം**; അതുവരെ ഒരു ഡാറ്റയും കാണില്ല. പഴയ Admin@123 / ServeGas@123 വീണ്ടും ഉപയോഗിക്കാൻ പറ്റില്ല.
- Passwords സെർവറിൽ scrypt hash ആയി മാത്രം സൂക്ഷിക്കുന്നു; ഒരു ബ്രൗസറിലേക്കും അയക്കില്ല.
- 8 തവണ തെറ്റായ password → 15 മിനിറ്റ് block.
- ആദ്യ password-കൾ GitHub-ലും docs-ലും ഉള്ളതുകൊണ്ട്: സെർവർ തുടങ്ങിയ ഉടനെ `gn` ആയി sign in ചെയ്ത് password മാറ്റുക, staff-നോടും അന്നുതന്നെ sign in ചെയ്യാൻ പറയുക. ഉപയോഗിക്കാത്ത account-കൾ Settings & Masters → Users ൽ disable ചെയ്യുക. Render-ൽ `INIT_ADMIN_PASSWORD` സ്വയം random ആണ്; `INIT_STAFF_PASSWORD` ഉം മാറ്റി staff-ന് നേരിട്ട് പറയാം.
- "Download full backup" ഫയലിൽ password hash-കൾ ഉണ്ട് – സുരക്ഷിതമായി സൂക്ഷിക്കുക.

## Microsoft 365 mailbox (app registration)

**എന്തുകൊണ്ട് സെർവർ വായിക്കുന്നു:** മുമ്പ് Fathima ബ്രൗസറിൽ Microsoft-ൽ sign in ചെയ്യണമായിരുന്നു, ആ tab തുറന്നിരിക്കുമ്പോൾ മാത്രം email വരുമായിരുന്നു. ഇപ്പോൾ ERP സെർവർ തന്നെ app registration ഉപയോഗിച്ച് 10 മിനിറ്റിൽ ഒരിക്കൽ വായിക്കും – ആരും sign in ചെയ്തില്ലെങ്കിലും. Secret സെർവറിൽ മാത്രം; ഒരു ബ്രൗസറിലും എത്തില്ല. വായിക്കാൻ മാത്രം (Mail.Read) – email അയക്കുകയോ മായ്ക്കുകയോ ഇല്ല.

### 1. App ഉണ്ടാക്കുക (Microsoft Entra admin center)
1. entra.microsoft.com → **App registrations → New registration**. പേര്: `ServeGas ERP Server`. "Single tenant". Redirect URI വേണ്ട → Register.
2. **Overview** ൽ നിന്ന് *Directory (tenant) ID*, *Application (client) ID* copy ചെയ്യുക.
3. **Certificates & secrets → New client secret** (24 months) → **Value** copy ചെയ്യുക (ഒരിക്കൽ മാത്രം കാണിക്കും). കാലാവധി തീരുംമുമ്പ് പുതിയത് ഉണ്ടാക്കി മാറ്റണം – calendar-ൽ കുറിക്കുക.
4. Enterprise applications → `ServeGas ERP Server` → *Object ID* copy ചെയ്യുക (അടുത്ത ഘട്ടത്തിന്).

### 2. ഏത് mailbox-കൾ മാത്രം വായിക്കാം എന്ന് പരിമിതപ്പെടുത്തുക (പ്രധാനം)
Entra-യിൽ "Mail.Read" Application permission **കൊടുക്കരുത്** – അത് കമ്പനിയിലെ എല്ലാ mailbox-ഉം വായിക്കാൻ അനുവദിക്കും. പകരം Exchange Online PowerShell-ൽ (IT ചെയ്യുക):

```powershell
Connect-ExchangeOnline
New-ServicePrincipal -AppId <Application (client) ID> -ObjectId <Enterprise app Object ID> -DisplayName "ServeGas ERP Server"
Set-Mailbox contact@servegas.qa -CustomAttribute10 "ServeGasERP"
# ഓരോ സ്റ്റാഫിന്റെയും സ്വന്തം mailbox വേണമെങ്കിൽ അവർക്കും ഇതേ attribute:
# Set-Mailbox asif@servegas.qa -CustomAttribute10 "ServeGasERP"
New-ManagementScope -Name "ServeGas ERP mailboxes" -RecipientRestrictionFilter "CustomAttribute10 -eq 'ServeGasERP'"
New-ManagementRoleAssignment -App <Application (client) ID> -Role "Application Mail.Read" -CustomResourceScope "ServeGas ERP mailboxes"
# പരിശോധന:
Test-ServicePrincipalAuthorization -Identity <Application (client) ID> -Resource contact@servegas.qa
```
Microsoft-ന്റെ വിശദീകരണം: https://learn.microsoft.com/graph/auth-limit-mailbox-access . മാറ്റം പ്രാബല്യത്തിൽ വരാൻ 30 മിനിറ്റ് – 2 മണിക്കൂർ എടുക്കാം.

### 3. സെർവറിൽ ചേർക്കുക
`M365_TENANT_ID`, `M365_CLIENT_ID`, `M365_CLIENT_SECRET` എന്നിവ Render → Environment ൽ (അല്ലെങ്കിൽ ഓഫീസ് കമ്പ്യൂട്ടറിൽ environment variables ആയി) ചേർത്ത് restart. ERP → **Company Mailbox Sync** ൽ "Sync now" അമർത്തി പരിശോധിക്കുക. Interval, "First sync: look back (days)", Automatic on/off എന്നിവ അതേ പേജിൽ GN Master-ന് മാറ്റാം.

### സ്വന്തം mailbox (My Email Account)
GN Master, Employee master-ൽ ആ ജീവനക്കാരന്റെ email വിലാസം ചേർക്കണം. ശേഷം ജീവനക്കാരൻ **Connect my mailbox** അമർത്തിയാൽ സെർവർ ആ mailbox മാത്രം വായിക്കും. ഒരാൾക്ക് മറ്റൊരാളുടെ വിലാസം ടൈപ്പ് ചെയ്ത് വായിക്കാൻ പറ്റില്ല.

## TEST VERSION ഡാറ്റ സെർവറിലേക്ക് മാറ്റാൻ
പഴയ ബ്രൗസർ TEST VERSION-ൽ `gn` → Settings & Masters → System & data → **Download full backup**. പുതിയ സെർവറിൽ `gn` → അതേ സ്ഥലത്ത് **Restore** → ആ ഫയൽ. (Restore-ന് മുമ്പ് സെർവർ സ്വയം ഒരു backup എടുക്കും.) Restore കഴിഞ്ഞാൽ മറ്റുള്ളവർ വീണ്ടും sign in ചെയ്ത് പുതിയ password സെറ്റ് ചെയ്യണം.

## Backup
- ദിവസവും സ്വയം: `data/backups/erp-*.sqlite` (അവസാന 30). "Create server backup" ബട്ടൺ ഉടനെ ഒന്ന് എടുക്കും. "Reset all data", "Restore" എന്നിവയ്ക്ക് മുമ്പും സ്വയം backup.
- "Download full backup" – JSON ഫയൽ, ഇതേ പേജിൽ Restore ചെയ്യാം.
- Attachments `data/files/` ൽ; ഓഫീസ് കമ്പ്യൂട്ടറിലാണെങ്കിൽ `data` folder മുഴുവൻ ഇടയ്ക്ക് വേറെ ഇടത്ത് copy ചെയ്യുക.

## പരിശോധന
`npm test` – ഒരു താൽക്കാലിക സെർവർ തുടങ്ങി sign-in, password മാറ്റം, Fathima → Asif assignment, അനുമതികൾ, attachments, rename, backup/restore എന്നിവ പരിശോധിക്കും.
