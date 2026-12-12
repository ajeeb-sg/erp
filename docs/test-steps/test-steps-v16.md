# ServeGas ERP TEST (16) – "Mails from" തീയതി (പഴയ ബാക്ക്‌ലോഗ് ഒഴിവാക്കാൻ)

പാസ്‌വേഡ്: `ServeGas@123`. എല്ലാ യൂസർമാരെയും ഒരേ ബ്രൗസറിൽ വേറെ ടാബുകളിൽ തുറക്കുക.

## എന്താണ് ഇത്
- **Unprocessed Emails** പേജിന്റെ മുകളിൽ: **📅 Mails from: [തീയതി] [Change]**.
- ആ തീയതി മുതൽ വന്ന മെയിലുകൾ മാത്രമേ ERP-യിലേക്ക് സിങ്ക് ആകൂ (കമ്പനി മെയിൽബോക്സും സ്വന്തം മെയിൽബോക്സുകളും). അതിന് മുമ്പുള്ളവ (ഇതിനകം കൈകാര്യം ചെയ്ത പഴയ മെയിലുകൾ) വരില്ല.
- **മാറ്റാൻ പറ്റുന്നവർ:** GN Master (gn), General Manager Muhammad Salah (salah), Fathima (fathima). മറ്റുള്ളവർക്ക് ഈ ബാർ കാണില്ല.
- ഇതേ സെറ്റിംഗ് **Email Synchronisation** പേജിലും ഉണ്ട് ("Capture emails from date").
- തീയതി സേവ് ചെയ്യുമ്പോൾ അതിന് മുമ്പുള്ള, ആർക്കും കൊടുക്കാത്ത Unprocessed മെയിലുകൾ ഇതിനകം ലിസ്റ്റിൽ ഉണ്ടെങ്കിൽ, അവയെ **"Before ERP start date"** ഫോൾഡറിലേക്ക് മാറ്റണോ എന്ന് ചോദിക്കും. ഡിലീറ്റ് ആകില്ല. അലോക്കേറ്റ് ചെയ്തവയെ തൊടില്ല.

## ടെസ്റ്റ്
1. **fathima** → Unprocessed Emails → **Change** → ഇന്നലത്തെ തീയതി → **Save**.
2. "Yes, move them" അമർത്തുക → Unprocessed എണ്ണം കുറയും, "Filed in folders → Before ERP start date" ൽ പഴയവ കാണാം.
3. **salah** (GM) ലോഗിൻ → Unprocessed Emails ൽ അതേ ബാർ കാണാം, മാറ്റാം. GM ഹോം (Company Overview) ൽ "Emails filed in folders", "Emails returned (wrongly allocated)" ടൈലുകളും ഉണ്ട്.
4. **absar** പോലുള്ള സ്റ്റാഫിന് ഈ ബാർ കാണില്ല.
