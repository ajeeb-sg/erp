# ServeGas ERP – സെർവർ സജ്ജീകരണം (Server setup)

ഇതുവരെ ERP-യിലെ ഡാറ്റ ഓരോ ബ്രൗസറിലും വെവ്വേറെയായിരുന്നു. ഇനി **ഒരു സെർവർ, ഒരു ഡാറ്റാബേസ്** – എല്ലാ കമ്പ്യൂട്ടറിലും എല്ലാവരും ഒരേ ഡാറ്റ കാണും. Fathima Asif-ന് ഒരു ജോലി കൊടുത്താൽ, Asif-ന്റെ കമ്പ്യൂട്ടറിൽ ഉടനെ കാണും; Asif status മാറ്റിയാൽ Fathima-ക്ക് ഉടനെ കാണും.

## എന്താണ് ഉള്ളത്

| ഫയൽ | എന്ത് |
|---|---|
| `index.html` | ERP പേജ് (മുമ്പത്തേതു തന്നെ). സെർവർ ഉണ്ടെങ്കിൽ സെർവർ ഉപയോഗിക്കും; ഇല്ലെങ്കിൽ (ഫയൽ നേരിട്ട് തുറന്നാൽ) പഴയ TEST VERSION ആയി പ്രവർത്തിക്കും. |
| `server/server.js` | സെർവർ: sign-in, ഡാറ്റ, ഫയലുകൾ, live update, backup. |
| `server/core.js` | ജോലി നിയമങ്ങൾ (ആര് എന്ത് കാണും, quotation approval, task lock). TEST VERSION-ലെ അതേ നിയമങ്ങൾ. |
| `server/mail.js` | Microsoft 365 mailbox വായിക്കുന്നത് (സെർവർ തന്നെ). |

Node.js 22.13 അല്ലെങ്കിൽ പുതിയത് (Azure-ൽ Node 24 LTS) മാത്രം മതി. വേറെ ഒന്നും install ചെയ്യേണ്ട (npm packages ഇല്ല). ഡാറ്റാബേസ് ഒരു ഫയൽ ആണ് (Azure-ൽ `/home/data/erp.sqlite`), attachments `/home/data/files/` ൽ, ദിവസേനയുള്ള backup `/home/data/backups/` ൽ (30 എണ്ണം സൂക്ഷിക്കും).

## Azure App Service B1-ൽ hosting (ഘട്ടം ഘട്ടമായി)

ഒരിക്കൽ മാത്രം ചെയ്യേണ്ടത്. ഏകദേശം 30 മിനിറ്റ്. ചെലവ്: B1 Linux plan, മാസം ഏകദേശം 13–15 USD (region അനുസരിച്ച് മാറും).

### 1. Web App ഉണ്ടാക്കുക
1. portal.azure.com → **Create a resource** → **Web App** → Create.
2. **Basics** tab:
   - Resource group: **Create new** → `servegas-erp-rg`
   - Name: `servegas-erp` (വിലാസം `servegas-erp-….azurewebsites.net` ആകും)
   - Publish: **Code**
   - Runtime stack: **Node 24 LTS**
   - Operating System: **Linux**
   - Region: **Qatar Central** (ഇല്ലെങ്കിൽ UAE North)
   - Pricing plan: **Create new** → **Basic B1**
3. **Deployment** tab:
   - Continuous deployment: **Enable**
   - GitHub account: sign in → Organization **ajeeb-sg**, Repository **erp**, Branch **main**
   - Basic authentication: **Disable**
4. **Review + create** → **Create**. തീർന്നാൽ **Go to resource**.

Azure സ്വയം GitHub-ൽ ഒരു deploy ഫയൽ (`.github/workflows/...yml`) ചേർക്കും. ഇനി `main`-ൽ ഓരോ മാറ്റം വരുമ്പോഴും അത് സ്വയം ടെസ്റ്റ് ചെയ്ത് Azure-ലേക്ക് deploy ചെയ്യും (GitHub → Actions ൽ കാണാം).

### 2. Settings ചേർക്കുക
Web App → **Settings → Environment variables → App settings** → ഓരോന്നും **+ Add** → അവസാനം **Apply**:

| Name | Value |
|---|---|
| `DATA_DIR` | `/home/data` |
| `TZ` | `Asia/Qatar` |
| `INIT_ADMIN_PASSWORD` | `gn` ന്റെ ആദ്യ password (നിങ്ങൾ തീരുമാനിക്കുന്നത്, ആരോടും പറയരുത്) |
| `INIT_STAFF_PASSWORD` | staff ന്റെ ആദ്യ password (staff-ന് നേരിട്ട് പറയുക) |
| `COMPANY_MAILBOX` | `contact@servegas.qa` |
| `M365_TENANT_ID`, `M365_CLIENT_ID`, `M365_CLIENT_SECRET` | Microsoft 365 ഭാഗം കഴിഞ്ഞ് (താഴെ) |

**ഇത് പ്രധാനം:** `DATA_DIR` `/home/data` ആയിരിക്കണം. `/home` ൽ ഉള്ളത് മാത്രമേ Azure restart ചെയ്യുമ്പോൾ നഷ്ടപ്പെടാതിരിക്കൂ.

### 3. General settings
Web App → **Settings → Configuration → General settings**:
- **Always On: On** (ഇല്ലെങ്കിൽ ആരും ഉപയോഗിക്കാത്തപ്പോൾ സെർവർ ഉറങ്ങും, email sync നിൽക്കും)
- **HTTPS Only: On**
- Startup Command: ശൂന്യമായി വിടുക (Azure സ്വയം `npm start` ഓടിക്കും)
- **Save**

Web App → **Monitoring → Health check** → Enable → Path: `/api/health` → Save.

### 4. ഒരു instance മാത്രം
Web App → **Scale out**: **Manual, 1 instance**. ഒരിക്കലും 2 ആക്കരുത്, autoscale വെക്കരുത്. ഡാറ്റാബേസ് ഒരു സെർവറിൽ മാത്രം പ്രവർത്തിക്കുന്ന തരമാണ്.

### 5. തുറക്കുക
Web App → **Overview → Default domain** ലിങ്ക് തുറക്കുക. `gn` + `INIT_ADMIN_PASSWORD` → പുതിയ password സെറ്റ് ചെയ്യുക. പിന്നെ ഓരോ staff-ഉം അന്നുതന്നെ sign in ചെയ്ത് പുതിയ password വെക്കണം.

### 6. (ഐച്ഛികം) സ്വന്തം വിലാസം `erp.servegas.qa`
Web App → **Settings → Custom domains → + Add custom domain** → domain provider-ൽ Azure പറയുന്ന CNAME, TXT records ചേർക്കുക → **Add**. Certificate: **App Service Managed Certificate** (സൗജന്യം).
ഇത് ചെയ്താൽ, പഴയ browser mailbox sign-in ഉപയോഗിക്കുന്നില്ലാത്തതിനാൽ Microsoft app-ൽ ഒന്നും മാറ്റേണ്ട.

### അറിയേണ്ടത്
- **Data എങ്ങനെ സൂക്ഷിക്കുന്നു:** Azure-ലെ `/home` ഒരു network drive ആണ്; അതിൽ ഡാറ്റാബേസ് നേരിട്ട് ഓടിച്ചാൽ "database is locked" പ്രശ്നം വരും. അതുകൊണ്ട് സെർവർ ഡാറ്റാബേസ് വേഗമുള്ള local disk-ൽ ഓടിക്കുന്നു, ഓരോ മാറ്റത്തിനും 3 സെക്കൻഡിനുള്ളിൽ ഒരു പൂർണ്ണ copy `/home/data/erp.sqlite` ലേക്ക് എഴുതുന്നു. Restart/deploy സമയത്ത് അവസാന copy എടുത്തിട്ടേ നിൽക്കൂ. (Azure-ൽ ഇത് സ്വയം ഓണാണ്; ഒരു setting-ഉം വേണ്ട.)
- **Update:** GitHub-ൽ `main` മാറുമ്പോൾ സ്വയം deploy. ഏകദേശം 1 മിനിറ്റ് സെർവർ restart ആകും – ജോലി സമയത്തിന് പുറത്ത് merge ചെയ്യുന്നതാണ് നല്ലത്.
- **Logs:** Web App → **Monitoring → Log stream**.
- **Backup ഫയലുകൾ കാണാൻ/download ചെയ്യാൻ:** Web App → **Development Tools → Advanced Tools → Go** → File Manager → `data/backups`. ആഴ്ചയിൽ ഒരിക്കൽ ERP-യിൽ "Download full backup" എടുത്ത് OneDrive-ൽ സൂക്ഷിക്കുന്നതും നല്ലതാണ്.

## സ്വന്തം കമ്പ്യൂട്ടറിൽ പരീക്ഷിക്കാൻ (ഐച്ഛികം)
nodejs.org ൽ നിന്ന് Node.js 24 LTS install → repository download → ആ folder-ൽ `npm start` → `http://localhost:3000`.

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
- ആദ്യ password-കൾ GitHub-ലും docs-ലും ഉള്ളതുകൊണ്ട്: സെർവർ തുടങ്ങിയ ഉടനെ `gn` ആയി sign in ചെയ്ത് password മാറ്റുക, staff-നോടും അന്നുതന്നെ sign in ചെയ്യാൻ പറയുക. ഉപയോഗിക്കാത്ത account-കൾ Settings & Masters → Users ൽ disable ചെയ്യുക. Azure-ൽ `INIT_ADMIN_PASSWORD`, `INIT_STAFF_PASSWORD` എന്നിവ സ്വന്തം password ആക്കിയാൽ GitHub-ലെ പഴയ password-കൾ ഉപയോഗശൂന്യമാകും.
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
Azure Web App → **Settings → Environment variables** ൽ `M365_TENANT_ID`, `M365_CLIENT_ID`, `M365_CLIENT_SECRET` ചേർത്ത് **Apply** (സെർവർ സ്വയം restart ആകും). ERP → **Company Mailbox Sync** ൽ "Sync now" അമർത്തി പരിശോധിക്കുക. Interval, "First sync: look back (days)", Automatic on/off എന്നിവ അതേ പേജിൽ GN Master-ന് മാറ്റാം.

### സ്വന്തം mailbox (My Email Account)
GN Master, Employee master-ൽ ആ ജീവനക്കാരന്റെ email വിലാസം ചേർക്കണം. ശേഷം ജീവനക്കാരൻ **Connect my mailbox** അമർത്തിയാൽ സെർവർ ആ mailbox മാത്രം വായിക്കും. ഒരാൾക്ക് മറ്റൊരാളുടെ വിലാസം ടൈപ്പ് ചെയ്ത് വായിക്കാൻ പറ്റില്ല.

## TEST VERSION ഡാറ്റ സെർവറിലേക്ക് മാറ്റാൻ
പഴയ ബ്രൗസർ TEST VERSION-ൽ `gn` → Settings & Masters → System & data → **Download full backup**. പുതിയ സെർവറിൽ `gn` → അതേ സ്ഥലത്ത് **Restore** → ആ ഫയൽ. (Restore-ന് മുമ്പ് സെർവർ സ്വയം ഒരു backup എടുക്കും.) Restore കഴിഞ്ഞാൽ മറ്റുള്ളവർ വീണ്ടും sign in ചെയ്ത് പുതിയ password സെറ്റ് ചെയ്യണം.

## Backup
- ദിവസവും സ്വയം: `data/backups/erp-*.sqlite` (അവസാന 30). "Create server backup" ബട്ടൺ ഉടനെ ഒന്ന് എടുക്കും. "Reset all data", "Restore" എന്നിവയ്ക്ക് മുമ്പും സ്വയം backup.
- "Download full backup" – JSON ഫയൽ, ഇതേ പേജിൽ Restore ചെയ്യാം.
- Attachments `/home/data/files/` ൽ. (Advanced Tools → File Manager വഴി download ചെയ്യാം.)

## പരിശോധന
`npm test` – (Azure deploy-ൽ ഇത് സ്വയം ഓടും) ഒരു താൽക്കാലിക സെർവർ തുടങ്ങി sign-in, password മാറ്റം, Fathima → Asif assignment, അനുമതികൾ, attachments, rename, backup/restore എന്നിവ പരിശോധിക്കും.
