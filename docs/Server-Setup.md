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

ഇത് ചെയ്യുന്ന ആൾ GitHub-ൽ `ajeeb-sg/erp`-ന്റെ **admin** ആയിരിക്കണം (Azure repository-യിൽ ഒരു deploy ഫയലും secret-ഉം ചേർക്കും). Azure subscription വേറെ കമ്പനിയുടെ tenant-ൽ ആയാലും കുഴപ്പമില്ല.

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
| `M365_TENANT_ID`, `M365_CLIENT_ID` | Microsoft 365 ഭാഗം കഴിഞ്ഞ് (താഴെ; script സ്വയം ചേർക്കും). Secret വേണ്ട. |

**ഇത് പ്രധാനം:** `DATA_DIR` `/home/data` ആയിരിക്കണം. `/home` ൽ ഉള്ളത് മാത്രമേ Azure restart ചെയ്യുമ്പോൾ നഷ്ടപ്പെടാതിരിക്കൂ.

**നിർബന്ധം:** `INIT_ADMIN_PASSWORD`, `INIT_STAFF_PASSWORD` എന്നിവ ഇല്ലെങ്കിൽ, 8 അക്ഷരത്തിൽ കുറവാണെങ്കിൽ, അക്കം ഇല്ലെങ്കിൽ, അല്ലെങ്കിൽ GitHub-ലെ പഴയ password (Admin@123 / ServeGas@123) ആണെങ്കിൽ Azure-ൽ സെർവർ തുടങ്ങില്ല. `DATA_DIR` `/home`-ന് പുറത്താണെങ്കിലും തുടങ്ങില്ല. കാരണം **Monitoring → Log stream** ൽ കാണാം.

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
- **Deploy / restart സമയത്ത്:** Azure പുതിയ സെർവർ പഴയത് നിർത്തുന്നതിന് മുമ്പേ തുടങ്ങും. പുതിയ സെർവർ, പഴയത് അവസാന മാറ്റങ്ങൾ സേവ് ചെയ്ത് നിൽക്കുന്നത് വരെ കാത്തിരിക്കും (`/home/data/erp.lock`), അതിനാൽ ഒരു മാറ്റവും നഷ്ടപ്പെടില്ല. ആ കുറച്ച് സെക്കൻഡ് "The ERP server is starting" എന്ന് കാണിച്ചേക്കാം; പേജ് സ്വയം വീണ്ടും ശ്രമിക്കും. പഴയ സെർവർ crash ആയാൽ പുതിയത് ഏകദേശം 20 സെക്കൻഡ് കാത്തിട്ട് തുടങ്ങും.
- **സേവ് ചെയ്ത copy കേടായാൽ:** സെർവർ ഏറ്റവും പുതിയ നല്ല backup-ൽ നിന്ന് തുടങ്ങും, GN Master-ന് notification വരും (ആ backup-ന് ശേഷമുള്ള മാറ്റങ്ങൾ ഉണ്ടാകില്ല). ഒരു നല്ല copy-ഉം ഇല്ലെങ്കിൽ, ഒന്നും മായ്ക്കാതിരിക്കാൻ സെർവർ തുടങ്ങില്ല – Log stream നോക്കുക.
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
| `INIT_ADMIN_PASSWORD` | `gn` ന്റെ ആദ്യ password | Admin@123 (Azure-ൽ നിർബന്ധമായും സ്വന്തം password) |
| `INIT_STAFF_PASSWORD` | staff ന്റെ ആദ്യ / reset password | ServeGas@123 (Azure-ൽ നിർബന്ധമായും സ്വന്തം password) |
| `COMPANY_MAILBOX` | കമ്പനി mailbox | contact@servegas.qa |
| `M365_TENANT_ID`, `M365_CLIENT_ID` | ServeGas tenant ID, mail app-ന്റെ client ID (താഴെ) | – |
| `M365_CLIENT_SECRET` | Azure-ൽ വേണ്ട (managed identity). Azure ഇല്ലാതെ ഓടിക്കുമ്പോൾ മാത്രം | – |
| `M365_MI_CLIENT_ID` | user-assigned managed identity ആണെങ്കിൽ അതിന്റെ client ID (system-assigned-ന് വേണ്ട) | – |
| `RESET_MAIL_TO` | "Forgot password" mail പോകുന്ന വിലാസം | `COMPANY_MAILBOX` (contact@servegas.qa) |
| `SEED_DEMO=1` | ആദ്യ തുടക്കത്തിൽ DEMO emails ചേർക്കണോ | ഇല്ല |
| `FILE_MAX_MB` | ഒരു attachment-ന്റെ പരമാവധി വലിപ്പം | 25 |
| `MIN_FREE_MB` | disk-ൽ ഇത്രയും സ്ഥലം ബാക്കി ഇല്ലെങ്കിൽ പുതിയ attachment സ്വീകരിക്കില്ല | 300 |
| `BACKUP_KEEP` | എത്ര server backup സൂക്ഷിക്കണം | 30 |
| `SESSION_IDLE_HOURS`, `SESSION_MAX_DAYS` | ഉപയോഗിക്കാതെ ഇത്ര മണിക്കൂർ / ആകെ ഇത്ര ദിവസം കഴിഞ്ഞാൽ വീണ്ടും sign in | 12 / 30 |
| `PERSIST_SECONDS` | Azure-ൽ മാറ്റങ്ങൾ `/home`-ലേക്ക് എത്ര സെക്കൻഡ് കൂടുമ്പോൾ സേവ് ചെയ്യണം | 3 |
| `TRUST_PROXY` | `1` = സെർവർ nginx / Cloudflare പോലെ ഒരു proxy-ക്ക് പിന്നിൽ (visitor-ന്റെ IP അതിൽ നിന്ന് എടുക്കും) | Azure-ൽ ഓൺ, മറ്റിടത്ത് ഓഫ് |
| `TZ` | സമയ മേഖല | Asia/Qatar |

## Password സുരക്ഷ

- എല്ലാ account-ഉം ആദ്യ sign-in-ൽ **പുതിയ password സെറ്റ് ചെയ്യണം**; അതുവരെ ഒരു ഡാറ്റയും കാണില്ല. പഴയ Admin@123 / ServeGas@123 വീണ്ടും ഉപയോഗിക്കാൻ പറ്റില്ല.
- Passwords സെർവറിൽ scrypt hash ആയി മാത്രം സൂക്ഷിക്കുന്നു; ഒരു ബ്രൗസറിലേക്കും അയക്കില്ല.
- ഒരു username-ന് 8 തവണ തെറ്റായ password → 15 മിനിറ്റ് block. ഒരേ IP-യിൽ നിന്ന് പല username-കളിലായി 30 തവണ തെറ്റിയാൽ ആ IP 15 മിനിറ്റ് block.
- ആദ്യ password-കൾ GitHub-ലും docs-ലും ഉള്ളതുകൊണ്ട്: സെർവർ തുടങ്ങിയ ഉടനെ `gn` ആയി sign in ചെയ്ത് password മാറ്റുക, staff-നോടും അന്നുതന്നെ sign in ചെയ്യാൻ പറയുക. ഉപയോഗിക്കാത്ത account-കൾ Settings & Masters → Users ൽ disable ചെയ്യുക. Azure-ൽ `INIT_ADMIN_PASSWORD`, `INIT_STAFF_PASSWORD` എന്നിവ നിർബന്ധമാണ് (ഇല്ലെങ്കിൽ സെർവർ തുടങ്ങില്ല), അതിനാൽ GitHub-ലെ പഴയ password-കൾ അവിടെ പ്രവർത്തിക്കില്ല.
- "Download full backup" ഫയലിൽ password hash-കൾ ഉണ്ട് – സുരക്ഷിതമായി സൂക്ഷിക്കുക.


### "Forgot password or username?" (sign-in പേജ്)

- Staff തന്റെ username, അല്ലെങ്കിൽ മുഴുവൻ പേര്, അല്ലെങ്കിൽ email ടൈപ്പ് ചെയ്യുന്നു.
- ERP അവരുടെ **username-ഉം ഒരു താൽക്കാലിക password-ഉം** `contact@servegas.qa` ലേക്ക് email ചെയ്യും (`RESET_MAIL_TO` വെച്ച് മാറ്റാം). Staff-ന്റെ സ്വന്തം mail-ലേക്ക് അയക്കില്ല.
- ആ mailbox നോക്കുന്നയാൾ ആൾ ശരിയാണെന്ന് ഉറപ്പാക്കി (നേരിട്ടോ ഫോണിലോ) അത് കൊടുക്കുക. 24 മണിക്കൂർ മാത്രം; sign in ചെയ്താൽ ഉടനെ പുതിയ password സെറ്റ് ചെയ്യണം.
- അതുവരെ പഴയ password-ഉം പ്രവർത്തിക്കും. ആരെങ്കിലും വെറുതെ ചോദിച്ചാൽ ആരുടെയും login പൂട്ടില്ല.
- Mail അയക്കാൻ പറ്റിയില്ലെങ്കിൽ (Microsoft 365 connect ചെയ്തിട്ടില്ല / Mail.Send കൊടുത്തിട്ടില്ല) GN Master-ന് ERP-യിൽ notification വരും; അവർ Users → Reset password ചെയ്യുക.
- ഒരു IP-ൽ നിന്ന് 15 മിനിറ്റിൽ 5 request, ഒരാൾക്ക് 3 mail മാത്രം.

### Password മറന്നാൽ (reset)

- **ഒരു staff:** `gn` → Settings & Masters → Users & access → **Reset password** → gn ഒരു താൽക്കാലിക password ടൈപ്പ് ചെയ്യുന്നു (8+ അക്ഷരം, ഒരു അക്കം). അത് ആ വ്യക്തിക്ക് കൊടുക്കുക; sign in ചെയ്ത് ഉടനെ പുതിയ password സെറ്റ് ചെയ്യണം. അല്ലെങ്കിൽ അവർ തന്നെ sign-in പേജിലെ **Forgot password** ഉപയോഗിക്കാം (മുകളിൽ).
- **`gn` (അല്ലെങ്കിൽ ആരെങ്കിലും) – ERP-ൽ കയറാതെ:** web app മാറ്റാൻ അനുവാദമുള്ള ആൾ (Azure CLI-ൽ `az login`, Node.js വേണം) repository ഫോൾഡറിൽ:
  ```powershell
  pwsh -File scripts/reset-password.ps1 gn
  ```
  Script ഒരു താൽക്കാലിക password ഉണ്ടാക്കി ഒരിക്കൽ മാത്രം കാണിക്കും; സെർവറിലേക്ക് അതിന്റെ hash മാത്രം പോകും. Sign in ചെയ്യുമ്പോൾ പുതിയ password സെറ്റ് ചെയ്യണം. ആ account-ന്റെ എല്ലാ session-ഉം അവസാനിക്കും, 15 മിനിറ്റ് block നീങ്ങും, audit log-ൽ രേഖപ്പെടുത്തും.
- Script ഇല്ലാതെ: Azure portal → Web App → **SSH** (അല്ലെങ്കിൽ Advanced Tools → Bash) → `echo '{"u":"gn"}' > /home/data/reset-password.json`. കുറച്ച് സെക്കൻഡിനുള്ളിൽ password ആദ്യ password ആകും (`gn`-ന് `INIT_ADMIN_PASSWORD`, staff-ന് `INIT_STAFF_PASSWORD`); മറുപടി `/home/data/reset-password.done.json`-ൽ.

## Microsoft 365 mailbox (app registration)

**എന്തുകൊണ്ട് സെർവർ വായിക്കുന്നു:** മുമ്പ് Fathima ബ്രൗസറിൽ Microsoft-ൽ sign in ചെയ്യണമായിരുന്നു, ആ tab തുറന്നിരിക്കുമ്പോൾ മാത്രം email വരുമായിരുന്നു. ഇപ്പോൾ ERP സെർവർ തന്നെ 10 മിനിറ്റിൽ ഒരിക്കൽ വായിക്കും – ആരും sign in ചെയ്തില്ലെങ്കിലും. വായിക്കാൻ മാത്രം (Mail.Read) – email മായ്ക്കുകയോ മാറ്റുകയോ ഇല്ല. അയക്കുന്നത് ഒന്നുമാത്രം: "Forgot password" mail, contact@ ൽ നിന്ന് contact@ ലേക്ക് (Mail.Send ആ ഒരു mailbox-ന് മാത്രം).

**Secret ഇല്ല:** Azure-ൽ ERP web app-ന് ഒരു managed identity ഉണ്ട് (Gravity BP tenant). അത് Gravity BP-യുടെ multi-tenant app registration **ServeGas ERP Mail Reader** (`1199d742-bc8d-4f26-9ca1-acef31ec2fc7`)-ന് വേണ്ടി ഉറപ്പ് നൽകുന്നു (federated credential). അതിനാൽ password-ഓ secret-ഓ ഒരിടത്തും സൂക്ഷിക്കുന്നില്ല; കാലാവധി തീരുന്ന secret മാറ്റേണ്ടതുമില്ല. ServeGas admin ചെയ്യേണ്ടത് രണ്ട് കാര്യം: ഈ app ServeGas tenant-ൽ ചേർക്കുക, ഏത് mailbox മാത്രം വായിക്കാം എന്ന് Exchange-ൽ പരിമിതപ്പെടുത്തുക.

### 1. ServeGas admin: script (എളുപ്പവഴി)
ഈ repository folder-ൽ:

```powershell
pwsh -File scripts/setup-m365-mail.ps1
```

Browser-ൽ രണ്ടു തവണ sign in (Azure CLI, Exchange Online). Script: app ServeGas tenant-ൽ ചേർക്കും, `contact@servegas.qa`-ക്ക് tag ഇടും, Exchange-ൽ ആ mailbox മാത്രം വായിക്കാൻ അനുവദിക്കും, Azure web app-ൽ `M365_TENANT_ID`, `M365_CLIENT_ID` ചേർക്കും (ഇതിന് ആ കമ്പ്യൂട്ടറിൽ info@gravity-bp.com Azure CLI login വേണം; ഇല്ലെങ്കിൽ `-SkipWebApp`). Browser sign-in നടക്കുന്നില്ലെങ്കിൽ `-DeviceCode`. സ്റ്റാഫിന്റെ mailbox-കളും വേണമെങ്കിൽ: `-StaffMailboxes asif@servegas.qa,fathima@servegas.qa`. വേണ്ട role: Global Administrator, അല്ലെങ്കിൽ Application Administrator + Exchange Administrator.

### 2. അതേ കാര്യം കൈകൊണ്ട് (script ഇല്ലാതെ)
Entra-യിൽ "Mail.Read" Application permission **കൊടുക്കരുത്** – അത് കമ്പനിയിലെ എല്ലാ mailbox-ഉം വായിക്കാൻ അനുവദിക്കും.

```powershell
az login --tenant 853d0423-c989-4fe1-b00b-7b25fa27968d --allow-no-subscriptions
az ad sp create --id 1199d742-bc8d-4f26-9ca1-acef31ec2fc7
az ad sp show --id 1199d742-bc8d-4f26-9ca1-acef31ec2fc7 --query id -o tsv   # ഈ object ID താഴെ വേണം

Connect-ExchangeOnline -DisableWAM
$appId = "1199d742-bc8d-4f26-9ca1-acef31ec2fc7"
New-ServicePrincipal -AppId $appId -ObjectId <object ID> -DisplayName "ServeGas ERP Mail Reader"
Set-Mailbox contact@servegas.qa -CustomAttribute10 "ServeGasERP"
# സ്റ്റാഫിന്റെ സ്വന്തം mailbox വേണമെങ്കിൽ അവർക്കും ഇതേ attribute:
# Set-Mailbox asif@servegas.qa -CustomAttribute10 "ServeGasERP"
New-ManagementScope -Name "ServeGas ERP mailboxes" -RecipientRestrictionFilter "CustomAttribute10 -eq 'ServeGasERP'"
New-ManagementRoleAssignment -App $appId -Role "Application Mail.Read" -CustomResourceScope "ServeGas ERP mailboxes"
# "Forgot password" mail അയക്കാൻ: contact@ ൽ നിന്ന് മാത്രം (മറ്റൊരു mailbox-ൽ നിന്നും അയക്കാൻ പറ്റില്ല)
Set-Mailbox contact@servegas.qa -CustomAttribute11 "ServeGasERPSend"
New-ManagementScope -Name "ServeGas ERP sender" -RecipientRestrictionFilter "CustomAttribute11 -eq 'ServeGasERPSend'"
New-ManagementRoleAssignment -App $appId -Role "Application Mail.Send" -CustomResourceScope "ServeGas ERP sender"
Test-ServicePrincipalAuthorization -Identity $appId -Resource contact@servegas.qa   # InScope: True
```

പിന്നെ Azure web app-ൽ (Gravity BP login):

```powershell
az webapp config appsettings set -g rg-servegas-erp -n servegas-erp --subscription 85647f61-6192-46cb-be24-f6987dcc640b -o none --settings M365_TENANT_ID=853d0423-c989-4fe1-b00b-7b25fa27968d M365_CLIENT_ID=1199d742-bc8d-4f26-9ca1-acef31ec2fc7
```

Microsoft-ന്റെ വിശദീകരണം: https://learn.microsoft.com/graph/auth-limit-mailbox-access . Exchange മാറ്റം പ്രാബല്യത്തിൽ വരാൻ 30 മിനിറ്റ് – 2 മണിക്കൂർ എടുക്കാം. ശേഷം ERP → **Company Mailbox Sync** ൽ "Sync now" അമർത്തി പരിശോധിക്കുക. Interval, "First sync: look back (days)", Automatic on/off എന്നിവ അതേ പേജിൽ GN Master-ന് മാറ്റാം. നിർത്താൻ: ServeGas Entra-യിൽ enterprise application "ServeGas ERP Mail Reader" delete ചെയ്യുക.

### 3. Gravity BP ഭാഗം (ചെയ്തു കഴിഞ്ഞു)
Web app-ന്റെ system-assigned managed identity ഓൺ ആണ്. App registration **ServeGas ERP Mail Reader**: Gravity BP tenant, multi-tenant, secret ഇല്ല, API permission ഇല്ല. Federated credential: issuer `https://login.microsoftonline.com/696e38f2-bfcf-475b-9f44-c5a657793af5/v2.0`, subject = web app identity-യുടെ principal ID, audience `api://AzureADTokenExchange`. Web app പുതുതായി ഉണ്ടാക്കിയാൽ (ഉദാ: Qatar-ലേക്ക് മാറ്റുമ്പോൾ) ആ identity-ക്ക് ഒരു federated credential കൂടി ചേർക്കണം:

```bash
az webapp identity assign -g <resource group> -n <web app> --query principalId -o tsv
az ad app federated-credential create --id 1199d742-bc8d-4f26-9ca1-acef31ec2fc7 --parameters '{"name":"<web app>","issuer":"https://login.microsoftonline.com/696e38f2-bfcf-475b-9f44-c5a657793af5/v2.0","subject":"<principal ID>","audiences":["api://AzureADTokenExchange"]}'
```

### Azure ഇല്ലാതെ (ഓഫീസ് കമ്പ്യൂട്ടർ)
Managed identity Azure-ൽ മാത്രമേ ഉള്ളൂ. ഓഫീസ് കമ്പ്യൂട്ടറിൽ ServeGas tenant-ൽ ഒരു single-tenant app registration ഉണ്ടാക്കി അതിന്റെ client secret `M365_CLIENT_SECRET`-ൽ ഇടുക; Exchange ഘട്ടങ്ങൾ മുകളിലത്തെ പോലെ തന്നെ, ആ app ID ഉപയോഗിച്ച്. Secret ഉണ്ടെങ്കിൽ സെർവർ അതാണ് ഉപയോഗിക്കുക.

### സ്വന്തം mailbox (My Mailbox → Email settings)
GN Master, Employee master-ൽ ആ ജീവനക്കാരന്റെ email വിലാസം ചേർക്കണം. ശേഷം ജീവനക്കാരൻ **Connect my mailbox** അമർത്തിയാൽ സെർവർ ആ mailbox മാത്രം വായിക്കും. ഒരാൾക്ക് മറ്റൊരാളുടെ വിലാസം ടൈപ്പ് ചെയ്ത് വായിക്കാൻ പറ്റില്ല.

## TEST VERSION ഡാറ്റ സെർവറിലേക്ക് മാറ്റാൻ
പഴയ ബ്രൗസർ TEST VERSION-ൽ `gn` → Settings & Masters → System & data → **Download full backup**. പുതിയ സെർവറിൽ `gn` → അതേ സ്ഥലത്ത് **Restore** → ആ ഫയൽ. (Restore-ന് മുമ്പ് സെർവർ സ്വയം ഒരു backup എടുക്കും.) Restore കഴിഞ്ഞാൽ TEST VERSION-ലെ password-കൾ പ്രവർത്തിക്കില്ല: GN Master ഒഴികെ എല്ലാവരുടെയും password `INIT_STAFF_PASSWORD` ആകും. അത് staff-ന് നേരിട്ട് പറയുക; ആദ്യ sign-in-ൽ ഓരോരുത്തരും പുതിയത് സെറ്റ് ചെയ്യണം.

## Backup
- ദിവസവും സ്വയം: `data/backups/erp-*.sqlite` (അവസാന 30). "Create server backup" ബട്ടൺ ഉടനെ ഒന്ന് എടുക്കും. "Reset all data", "Restore" എന്നിവയ്ക്ക് മുമ്പും സ്വയം backup.
- "Download full backup" – JSON ഫയൽ, ഇതേ പേജിൽ Restore ചെയ്യാം.
- Attachments `/home/data/files/` ൽ. (Advanced Tools → File Manager വഴി download ചെയ്യാം.) "Download full backup" JSON-ൽ attachments ഇല്ല.
- Azure-ന്റെ സ്വന്തം backup-ഉം നോക്കുക: Web App → **Backups**. Automatic backup ഓണാണെങ്കിൽ `/home` മുഴുവനായും (ഡാറ്റാബേസും attachments-ഉം) Azure സൂക്ഷിക്കും.

## പരിശോധന
`npm test` – (Azure deploy-ൽ ഇത് സ്വയം ഓടും) ഒരു താൽക്കാലിക സെർവർ തുടങ്ങി sign-in, password മാറ്റം, Fathima → Asif assignment, അനുമതികൾ, attachments, rename, backup/restore എന്നിവ പരിശോധിക്കും.
