<#
  ServeGas ERP - reset a person's password from outside the app, e.g. when nobody can sign in as GN Master.
  (For one member of staff the GN Master can also do it in the ERP: Settings & Masters -> Users & access -> Reset password.)

  Makes a random temporary password, shows it here once, and gives the running ERP server only a scrypt hash of it
  (a request file on the web app's storage, picked up by the server within seconds). The person signs in with it and
  must choose a new password straight away. Their open sessions end, a 15-minute sign-in block on the username is
  lifted, and the reset is recorded in the audit log. Nothing changes on a disabled account's status.

  Needs: Azure CLI signed in as someone who may change the web app (info@gravity-bp.com), and Node.js.
  Run from the repository folder:   pwsh -File scripts/reset-password.ps1 gn
                                     pwsh -File scripts/reset-password.ps1 fathima

  Without this script (Azure portal -> the web app -> SSH, or Advanced Tools / Kudu -> Bash):
    echo '{"u":"gn"}' > /home/data/reset-password.json
  sets the first-time password instead (INIT_ADMIN_PASSWORD for a GN Master, INIT_STAFF_PASSWORD for staff - see the
  web app's Environment variables); the answer appears in /home/data/reset-password.done.json.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)][string]$User,
  [string]$Subscription = '85647f61-6192-46cb-be24-f6987dcc640b', # gravitybp - info
  [string]$WebApp = 'servegas-erp',
  [string]$DataDir = '/home/data'
)
$ErrorActionPreference = 'Stop'
$env:AZURE_CORE_ENABLE_BROKER_ON_WINDOWS = 'false' # Azure CLI: browser page instead of the Windows account pop-up

$User = $User.Trim().ToLower()
if ($User -notmatch '^[a-z0-9._-]{1,30}$') { throw "'$User' is not an ERP username (letters, numbers, dot, dash)." }
if (-not (Get-Command az -ErrorAction SilentlyContinue)) { throw 'Azure CLI (az) is not installed: https://aka.ms/installazurecliwindows' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is not installed: https://nodejs.org' }

$token = az account get-access-token --subscription $Subscription --query accessToken -o tsv --only-show-errors
if ($LASTEXITCODE -ne 0 -or -not $token) { throw "No Azure CLI login for subscription $Subscription - run 'az login' (as info@gravity-bp.com) and try again." }
function Invoke-Kudu([string]$Command) { # a command on the web app's storage (/home), via its Kudu site, signed in with Entra
  $r = Invoke-RestMethod -Method Post -Uri "https://$WebApp.scm.azurewebsites.net/api/command" -Headers @{ Authorization = "Bearer $token" } `
    -ContentType 'application/json' -Body (@{ dir = '/home'; command = $Command } | ConvertTo-Json)
  if ($r.ExitCode -ne 0) { throw "Command on the web app failed: $($r.Error)" }
  $r.Output
}

# the temporary password and its hash, the same way the server makes them (Node's scrypt)
$h = @'
const c = require('node:crypto'), A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', pick = n => Array.from(c.randomBytes(n), b => A[b % 32]).join('');
const pw = 'Tmp-' + pick(4) + '-' + pick(4) + '-' + pick(4), salt = c.randomBytes(16).toString('hex');
console.log(JSON.stringify({ pw, salt, hash: c.scryptSync(pw, salt, 64).toString('hex') }));
'@ | node - | ConvertFrom-Json
if (-not $h.hash) { throw 'Node.js could not make the password hash.' }

$id = [guid]::NewGuid().ToString('N')
$req = @{ u = $User; id = $id; alg = 'scrypt'; salt = $h.salt; hash = $h.hash } | ConvertTo-Json -Compress
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($req))
Write-Host "Asking the ERP server ($WebApp) to reset the password of '$User'..."
Invoke-Kudu "sh -c `"echo $b64 | base64 -d > $DataDir/reset-password.json.part && mv $DataDir/reset-password.json.part $DataDir/reset-password.json`"" | Out-Null

$res = $null; $until = (Get-Date).AddSeconds(60)
while (-not $res -and (Get-Date) -lt $until) {
  Start-Sleep -Seconds 3
  $out = Invoke-Kudu "sh -c `"cat $DataDir/reset-password.done.json 2>/dev/null || true`""
  if ($out) { $d = $out | ConvertFrom-Json; if ($d.id -eq $id) { $res = $d } }
}
if (-not $res) {
  Invoke-Kudu "rm -f $DataDir/reset-password.json" | Out-Null
  throw "The ERP server did not answer within a minute - is it running? (https://$WebApp.azurewebsites.net/api/health) The request was withdrawn; nothing was changed."
}
Invoke-Kudu "rm -f $DataDir/reset-password.done.json" | Out-Null
if (-not $res.ok) {
  $hint = if ($res.admins) { "  GN Master usernames: $($res.admins -join ', ')" } else { '' }
  throw "Nothing was changed: $($res.error).$hint"
}

Write-Host ''
Write-Host "Password reset for '$($res.u)' ($($res.name))."
Write-Host "  Temporary password:  $($h.pw)" -ForegroundColor Yellow
Write-Host "  Sign in at https://$WebApp.azurewebsites.net with it; the ERP then asks for a new password."
Write-Host '  Any open sessions of this account were signed out. This password is not stored anywhere - give it to the person now.'
if (-not $res.active) { Write-Warning 'This account is disabled. A GN Master must enable it in Settings & Masters -> Users & access before it can sign in.' }
