# Zoho Books, മെയിൽ എന്നിവ ERP-യുമായി ബന്ധിപ്പിക്കാനുള്ള എളുപ്പവഴി

## ആദ്യം അറിയേണ്ടത്

ERP ഫയലിൽ Zoho Books, Microsoft 365 മെയിൽ എന്നിവയ്ക്കുള്ള സൗകര്യം ഇതിനകം തന്നെ ഉണ്ട്. ഇപ്പോൾ "Not connected" എന്ന് കാണിക്കുന്നതിന് കാരണം രണ്ടെണ്ണം മാത്രം:

1. ഫയൽ കമ്പ്യൂട്ടറിൽ നിന്ന് നേരിട്ട് തുറക്കുന്നു (`file://`). Microsoft-ഉം Zoho-ഉം sign-in അനുവദിക്കുന്നത് ഒരു `https://` വെബ് അഡ്രസിൽ തുറക്കുമ്പോൾ മാത്രമാണ്.
2. Microsoft-ലും Zoho-ലും ഓരോ "app registration" ചെയ്ത് കിട്ടുന്ന ID ERP-യിൽ ഇടണം.

ആകെ മൂന്ന് പടികൾ. ഏകദേശം 30 മിനിറ്റ്. പാസ്‌വേഡോ secret-ഓ ആർക്കും അയക്കേണ്ടതില്ല.

---

## പടി 1: ERP ഓൺലൈനിൽ ഇടുക (Netlify, സൗജന്യം, 5 മിനിറ്റ്)

1. `ServeGas-ERP-online.zip` ഡൗൺലോഡ് ചെയ്ത് unzip ചെയ്യുക. അതിൽ `ServeGas-ERP-online` എന്ന ഫോൾഡർ കിട്ടും (`index.html`, `_redirects` എന്നീ രണ്ട് ഫയലുകൾ).
2. **https://app.netlify.com/drop** തുറക്കുക. ഒരു സൗജന്യ അക്കൗണ്ട് ഉണ്ടാക്കുക (ഇല്ലെങ്കിൽ സൈറ്റ് ഒരു മണിക്കൂറിനു ശേഷം മായും).
3. ആ ഫോൾഡർ മുഴുവനായി പേജിലേക്ക് വലിച്ചിടുക (drag & drop).
4. `https://ഏതോ-പേര്.netlify.app` പോലെ ഒരു അഡ്രസ് കിട്ടും. Site settings-ൽ പേര് `servegas-erp` എന്നൊക്കെ മാറ്റാം. **ഈ അഡ്രസ് എഴുതി വെക്കുക.**
5. ആ അഡ്രസ് തുറന്ന് Admin ആയി login ചെയ്യുക. **Email Synchronisation** പേജിൽ "Redirect URI" എന്ന ബോക്സിൽ ഈ അഡ്രസ് തന്നെ കാണാം. അത് താഴെ രണ്ടിടത്തും വേണം.

`_redirects` ഫയലാണ് Zoho-യുടെ "CORS" പ്രശ്നം ഒഴിവാക്കുന്നത്. അതുകൊണ്ട് വേറെ proxy server ഒന്നും വേണ്ട.

---

## പടി 2: മെയിൽ (Microsoft 365 / Outlook) ബന്ധിപ്പിക്കുക (10 മിനിറ്റ്)

ഇത് Microsoft 365-ന്റെ **Global Admin** ആയ ആൾ ചെയ്യണം (നിങ്ങളുടെ IT ആളോ, നിങ്ങൾ തന്നെയോ).

1. **https://entra.microsoft.com** തുറക്കുക → **App registrations** → **New registration**.
2. Name: `ServeGas ERP`. "Accounts in this organizational directory only" തിരഞ്ഞെടുക്കുക.
3. Redirect URI: ലിസ്റ്റിൽ നിന്ന് **Single-page application (SPA)** തിരഞ്ഞെടുത്ത്, പടി 1-ൽ കിട്ടിയ അഡ്രസ് ഇടുക (ഉദാ: `https://servegas-erp.netlify.app/`). **Register** അമർത്തുക.
4. തുറക്കുന്ന പേജിൽ നിന്ന് രണ്ട് കാര്യം കോപ്പി ചെയ്യുക: **Application (client) ID**, **Directory (tenant) ID**.
5. ഇടതുവശത്ത് **API permissions** → **Add a permission** → **Microsoft Graph** → **Delegated** → `User.Read`, `Mail.Read`, `Mail.Read.Shared`, `offline_access` ടിക്ക് ചെയ്യുക → **Grant admin consent** അമർത്തുക.
6. ERP തുറന്ന് **Email Synchronisation** പേജിൽ ആ രണ്ട് ID-കൾ ഇട്ട് **Save** ചെയ്യുക → **Connect mailbox** അമർത്തി contact@servegas.qa ആയി sign-in ചെയ്യുക.

ഇത് വായിക്കാൻ മാത്രമുള്ള അനുമതിയാണ്. ERP മെയിൽ അയക്കുകയോ മായ്ക്കുകയോ ചെയ്യില്ല.

> Gmail, GoDaddy പോലെ വേറെ മെയിൽ സർവീസ് ആണെങ്കിൽ ഈ വഴി പറ്റില്ല. അപ്പോൾ പറഞ്ഞാൽ വേറെ വഴി നോക്കാം.

---

## പടി 3: Zoho Books ബന്ധിപ്പിക്കുക (10 മിനിറ്റ്)

ഇത് Zoho Books-ന്റെ admin അക്കൗണ്ടിൽ ചെയ്യണം.

1. നിങ്ങൾ Zoho-യിൽ login ചെയ്യുന്ന അഡ്രസ് നോക്കുക: `zoho.com` ആണോ, `zoho.in` ആണോ, `zoho.sa`/`zoho.ae` ആണോ. ഇതാണ് "data centre".
2. അതിനനുസരിച്ച് **https://api-console.zoho.com** (അല്ലെങ്കിൽ `.in`, `.sa`, `.ae`) തുറക്കുക → **Add Client** → **Client-based Applications**.
3. Client Name: `ServeGas ERP`. Homepage URL-ഉം Authorized Redirect URI-ഉം ആയി പടി 1-ലെ അഡ്രസ് തന്നെ ഇടുക. JavaScript Domain ചോദിച്ചാൽ അതേ അഡ്രസ് (അവസാനത്തെ `/` ഇല്ലാതെ). **Create**.
4. കിട്ടുന്ന **Client ID** കോപ്പി ചെയ്യുക.
5. ERP-യിൽ **Zoho Books** → **Settings** ടാബ്: Data centre തിരഞ്ഞെടുക്കുക, Client ID ഇടുക. "API proxy URL" **ഒഴിച്ചിടുക**. **Save settings**.
6. **Connect Zoho Books** അമർത്തി അനുവദിക്കുക → ServeGas organisation തിരഞ്ഞെടുക്കുക → **Sync now**.

ഇതും വായിക്കാൻ മാത്രമുള്ള അനുമതിയാണ്. Zoho-യിൽ ഒന്നും മാറ്റില്ല.

---

## ശ്രദ്ധിക്കേണ്ട കാര്യങ്ങൾ

- **ID-കൾ ചാറ്റിൽ അയക്കേണ്ട.** അവ ERP-യുടെ settings-ൽ മാത്രം ഇടുക.
- Zoho-ന്റെ sign-in ഒരു മണിക്കൂർ മാത്രം നിൽക്കും. പിന്നെ "Sign in again" അമർത്തണം (Zoho-യുടെ ഈ രീതിയിലുള്ള നിയമം).
- ഇത് **ടെസ്റ്റ് പതിപ്പ്** ആണ്. ഡാറ്റ ഓരോ കമ്പ്യൂട്ടറിലെയും ബ്രൗസറിലാണ് സൂക്ഷിക്കുന്നത്, ഒരു പൊതു server-ൽ അല്ല. അതായത് ഫാത്തിമ അവരുടെ കമ്പ്യൂട്ടറിൽ അസൈൻ ചെയ്യുന്നത് ആസിഫിന്റെ വേറെ കമ്പ്യൂട്ടറിൽ കാണില്ല. എല്ലാവർക്കും ഒരേ ഡാറ്റ കാണാൻ ഒരു ചെറിയ പൊതു server വേണം. അത് വേറെ ഒരു ജോലിയായി ചെയ്യാം.
- Netlify അഡ്രസ് അറിയുന്ന ആർക്കും login പേജ് കാണാം, പക്ഷേ ERP ഡാറ്റ ഒന്നും ആ സൈറ്റിൽ ഇല്ല.
