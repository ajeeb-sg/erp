# ServeGas ERP TEST (15) – മെയിൽ ഫോൾഡർ, തിരിച്ചയക്കൽ, റീഅസൈൻ

**ആദ്യം ശ്രദ്ധിക്കുക:** ടെസ്റ്റ് വേർഷനിൽ ഡാറ്റ ഒരു ബ്രൗസറിൽ മാത്രമാണ്. എല്ലാ യൂസർമാരെയും **ഒരേ ബ്രൗസറിൽ, വേറെ വേറെ ടാബുകളിൽ** തുറക്കുക. പാസ്‌വേഡ്: `ServeGas@123`.

## പുതിയതായി ഉള്ളത്
- **📁 Folder** : ഒരാൾക്ക് കൊടുക്കാൻ പറ്റാത്ത മെയിൽ (CV, കമ്പനി ഇൻട്രൊഡക്ഷൻ, അറിവിന് മാത്രം, സ്പാം) ഫോൾഡറിലേക്ക് മാറ്റാം. മെയിൽ **ഡിലീറ്റ് ആകില്ല**, Unprocessed ലിസ്റ്റിൽ നിന്ന് മാറും. ആര്, എപ്പോൾ മാറ്റി എന്ന് സേവ് ആകും.
- തുടക്കത്തിലെ ഫോൾഡറുകൾ: CV / Job applications (HR), Company introductions / Vendors, Info only (FYI), Spam / Not needed. ഫാത്തിമക്കും GN Master-നും **Manage folders** ൽ പുതിയത് ചേർക്കാം, പേര് മാറ്റാം.
- CV, Resume, "company profile", "unsubscribe" പോലുള്ള വാക്കുകൾ കണ്ടാൽ ലിസ്റ്റിൽ പച്ച നിറത്തിൽ **📁 suggested folder?** കാണിക്കും.
- മെയിൽ കിട്ടിയ ആൾക്ക്, അത് തന്റേതല്ലെങ്കിൽ: **Not mine – pass to the correct person** (ശരിയായ ആൾക്ക് നേരിട്ട് കൊടുക്കാം) അല്ലെങ്കിൽ **Not mine – return to Fathima** (ഫാത്തിമയുടെ Unprocessed ലിസ്റ്റിലേക്ക് തിരികെ). കാരണം നിർബന്ധം. ഫാത്തിമക്ക് നോട്ടിഫിക്കേഷൻ പോകും.
- ഫാത്തിമക്ക് (അല്ലെങ്കിൽ മാനേജർമാർക്ക്) **Reassign to the correct person** – പഴയ ആളുടെ ലിസ്റ്റിൽ നിന്ന് മാറി പുതിയ ആൾക്ക് ടാസ്ക് ആയി പോകും. ഹിസ്റ്ററി മുഴുവൻ ഉണ്ടാകും.

## ടെസ്റ്റ് 1 – ഫാത്തിമ ഫോൾഡറിലേക്ക് മാറ്റുന്നു
1. **fathima** ലോഗിൻ → **Unprocessed Emails**.
2. "Job application – Mechanical Site Engineer" മെയിലിന്റെ വരിയിൽ **📁 Folder** അമർത്തുക → ഫോൾഡർ (suggested: CV) → **Move to folder**.
3. Unprocessed എണ്ണം 1 കുറയും. **Filed in folders** ടൈലിൽ അമർത്തിയാൽ ഫോൾഡർ തിരിച്ച് കാണാം.
4. മെയിൽ Open → **Move back to Unprocessed** അമർത്തിയാൽ തിരികെ വരും.

## ടെസ്റ്റ് 2 – തെറ്റായ ആൾക്ക് പോയ മെയിൽ ശരിയായ ആൾക്ക്
1. ഫാത്തിമ: ഒരു മെയിൽ Open → Assigned employee = **Muhammed Absar** → Save.
2. ടാബ് 2: **absar** ലോഗിൻ → My Dashboard → ആ മെയിൽ Open → **Not mine – pass to the correct person…** → Leogin Joshi, കാരണം → Reassign.
3. ടാബ് 3: **leogin** → Assigned to me ൽ മെയിലും ടാസ്കും വരണം. ഫാത്തിമക്ക് നോട്ടിഫിക്കേഷൻ.

## ടെസ്റ്റ് 3 – ഫാത്തിമയിലേക്ക് തിരിച്ച്
1. leogin: മെയിൽ Open → **Not mine – return to Fathima** → കാരണം → OK.
2. ഫാത്തിമ: Unprocessed ലിസ്റ്റിൽ മെയിൽ **Returned by Leogin Joshi** എന്ന ലേബലോടെ വരും. പഴയ ടാസ്ക് "Cancelled" ആകും.
3. ഫാത്തിമ വീണ്ടും ശരിയായ ആൾക്ക് കൊടുക്കുക, അല്ലെങ്കിൽ ഫോൾഡറിലേക്ക് മാറ്റുക.

## ശ്രദ്ധിക്കുക
- ഫോൾഡർ ERP-യിൽ മാത്രമാണ്. Outlook / Microsoft 365 മെയിൽബോക്സിൽ മെയിൽ നീക്കുന്നില്ല (ERP-ക്ക് വായിക്കാൻ മാത്രം അനുവാദം – Mail.Read).
