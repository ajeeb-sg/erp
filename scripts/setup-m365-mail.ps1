<#
  ServeGas ERP - Microsoft 365 mail access for the ERP server. Run once, by a ServeGas admin.

  No secret exists anywhere. The ERP web app's Azure managed identity (Gravity BP tenant) vouches for the
  multi-tenant app registration "ServeGas ERP Mail Reader" through a federated credential. This script lets
  that app read only the chosen ServeGas mailboxes:
    1. Signs in to the ServeGas Microsoft 365 tenant (a browser page, not the Windows account pop-up).
    2. Adds the app to the ServeGas tenant (an enterprise application / service principal).
       No Graph permission is granted in Entra: an application Mail.Read there would let it read EVERY mailbox.
    3. In Exchange Online, lets the app read only the mailboxes tagged CustomAttribute10 = ServeGasERP,
       and send only from the company mailbox (CustomAttribute11 = ServeGasERPSend; "Forgot password" mails)
       (contact@servegas.qa, plus any -StaffMailboxes) - "RBAC for Applications".
    4. Puts M365_TENANT_ID and M365_CLIENT_ID on the Azure web app (removes an old M365_CLIENT_SECRET if one is there).
  Safe to run again: what exists is reused.

  Needs: Azure CLI; PowerShell module ExchangeOnlineManagement 3.7 or newer; a ServeGas admin
  (Global Administrator, or Application Administrator + Exchange Administrator); and, on this PC,
  an Azure CLI login that may change the web app (info@gravity-bp.com) - or use -SkipWebApp.

  Run from the repository folder:        pwsh -File scripts/setup-m365-mail.ps1
  If the browser sign-in does not work:  pwsh -File scripts/setup-m365-mail.ps1 -DeviceCode
  Staff mailboxes too ("Connect my mailbox"):  ... -StaffMailboxes asif@servegas.qa,fathima@servegas.qa

  To revoke: delete the enterprise application "ServeGas ERP Mail Reader" in the ServeGas Entra admin centre,
  or in Exchange (only this app's assignment - the role also has one for Organization Management):
    Get-ManagementRoleAssignment -Role 'Application Mail.Read' | Where-Object RoleAssignee -eq '<enterprise application object id>' | Remove-ManagementRoleAssignment
#>
[CmdletBinding()]
param(
  [string]$Tenant = 'servegas.qa',
  [string]$Mailbox = 'contact@servegas.qa',
  [string[]]$StaffMailboxes = @(),
  [string]$AppId = '1199d742-bc8d-4f26-9ca1-acef31ec2fc7', # ServeGas ERP Mail Reader (Gravity BP tenant, multi-tenant, federated credential only)
  [string]$AppName = 'ServeGas ERP Mail Reader',
  [string]$Subscription = '85647f61-6192-46cb-be24-f6987dcc640b', # gravitybp - info
  [string]$ResourceGroup = 'rg-servegas-erp',
  [string]$WebApp = 'servegas-erp',
  [switch]$SkipWebApp, # only the ServeGas part; prints the two settings for whoever manages the web app
  [switch]$DeviceCode  # sign in with a code at microsoft.com/devicelogin instead of a browser page
)
$ErrorActionPreference = 'Stop'
$env:AZURE_CORE_ENABLE_BROKER_ON_WINDOWS = 'false' # Azure CLI: browser page instead of the Windows account pop-up
$Tag = 'ServeGasERP'; $ScopeName = 'ServeGas ERP mailboxes'; $Role = 'Application Mail.Read'
$SendTag = 'ServeGasERPSend'; $SendScope = 'ServeGas ERP sender'; $SendRole = 'Application Mail.Send' # "Forgot password" mails: from and to $Mailbox only

function Invoke-Az { # az with a clear error; the output as one string
  $out = & az @args --only-show-errors
  if ($LASTEXITCODE -ne 0) { throw "az $($args[0..1] -join ' ') failed (exit code $LASTEXITCODE)" }
  $out -join "`n"
}
function Get-AzJson { $s = Invoke-Az @args -o json; if ([string]::IsNullOrWhiteSpace($s) -or $s.Trim() -eq 'null') { return $null }; $s | ConvertFrom-Json }

if (-not (Get-Command az -ErrorAction SilentlyContinue)) { throw 'Azure CLI (az) is not installed: https://aka.ms/installazurecliwindows' }
if (-not (Get-Module -ListAvailable ExchangeOnlineManagement | Where-Object Version -ge ([version]'3.7.0'))) {
  throw 'Install the Exchange Online module first:  Install-Module ExchangeOnlineManagement -Scope CurrentUser'
}
$before = try { Invoke-Az account show --query id -o tsv } catch { $null } # restored at the end
# the tenant id from Microsoft's public sign-in metadata (no sign-in needed)
$tid = ((Invoke-RestMethod "https://login.microsoftonline.com/$Tenant/v2.0/.well-known/openid-configuration").issuer -split '/')[3]

try {
  Write-Host "1/4  Sign in to the ServeGas tenant ($Tenant, $tid) as a ServeGas admin..."
  $login = @('login', '--tenant', $tid, '--allow-no-subscriptions', '-o', 'none'); if ($DeviceCode) { $login += '--use-device-code' }
  Invoke-Az @login | Out-Null
  $acct = @(Get-AzJson account list) | Where-Object tenantId -eq $tid | Select-Object -First 1
  if (-not $acct) { throw "No Azure CLI login for tenant $tid after signing in." }
  Invoke-Az account set --subscription $acct.id | Out-Null
  $who = $acct.user.name
  Write-Host "     signed in as $who"

  Write-Host "2/4  Add '$AppName' ($AppId) to the ServeGas tenant"
  $sp = Get-AzJson ad sp list --filter "appId eq '$AppId'" --query '[0]'
  if ($sp) { Write-Host "     already added (object id $($sp.id))" }
  else { $sp = Get-AzJson ad sp create --id $AppId; Write-Host "     added (object id $($sp.id))" }

  Write-Host "3/4  Exchange Online: the app may read only mailboxes tagged CustomAttribute10 = $Tag"
  Import-Module ExchangeOnlineManagement
  if ($DeviceCode) { Connect-ExchangeOnline -Device -ShowBanner:$false } else { Connect-ExchangeOnline -UserPrincipalName $who -DisableWAM -ShowBanner:$false }
  try {
    $exoSp = try { Get-ServicePrincipal -Identity $AppId -ErrorAction Stop } catch { $null }
    if (-not $exoSp) {
      New-ServicePrincipal -AppId $AppId -ObjectId $sp.id -DisplayName $AppName | Out-Null
      Write-Host '     Exchange service principal created'
    }
    elseif ("$($exoSp.ObjectId)" -ne $sp.id) {
      throw "Exchange's service principal for $AppId has object id $($exoSp.ObjectId), not the enterprise application's $($sp.id). Remove it (Remove-ServicePrincipal -Identity $($exoSp.ObjectId)) and run this script again."
    }
    foreach ($m in @($Mailbox) + $StaffMailboxes) {
      $mb = Get-Mailbox -Identity $m
      if ($mb.CustomAttribute10 -and $mb.CustomAttribute10 -ne $Tag) {
        throw "$m already uses CustomAttribute10 for something else ('$($mb.CustomAttribute10)'). Nothing was changed on it - pick another custom attribute in this script."
      }
      if ($mb.CustomAttribute10 -ne $Tag) { Set-Mailbox -Identity $m -CustomAttribute10 $Tag; Write-Host "     tagged $m" } else { Write-Host "     $m already tagged" }
    }
    if (-not $(try { Get-ManagementScope -Identity $ScopeName -ErrorAction Stop } catch { $null })) {
      New-ManagementScope -Name $ScopeName -RecipientRestrictionFilter "CustomAttribute10 -eq '$Tag'" | Out-Null
      Write-Host "     scope '$ScopeName' created"
    }
    # this app's own assignment: another app (e.g. an earlier one with a client secret) may use the same scope
    if (-not (Get-ManagementRoleAssignment -Role $Role -ErrorAction SilentlyContinue | Where-Object { "$($_.RoleAssignee)" -eq $sp.id -and "$($_.CustomResourceScope)" -eq $ScopeName })) {
      New-ManagementRoleAssignment -App $AppId -Role $Role -CustomResourceScope $ScopeName | Out-Null
      Write-Host "     '$Role' assigned, limited to '$ScopeName'"
    }
    else { Write-Host "     '$Role' already assigned to this app" }
    # "Forgot password" on the ERP sign-in page emails a temporary password to $Mailbox, sent from $Mailbox: send rights on that one mailbox only
    $mb = Get-Mailbox -Identity $Mailbox
    if ($mb.CustomAttribute11 -and $mb.CustomAttribute11 -ne $SendTag) { throw "$Mailbox already uses CustomAttribute11 for something else ('$($mb.CustomAttribute11)'). Nothing was changed on it - pick another custom attribute in this script." }
    if ($mb.CustomAttribute11 -ne $SendTag) { Set-Mailbox -Identity $Mailbox -CustomAttribute11 $SendTag; Write-Host "     $Mailbox tagged for sending" }
    if (-not $(try { Get-ManagementScope -Identity $SendScope -ErrorAction Stop } catch { $null })) {
      New-ManagementScope -Name $SendScope -RecipientRestrictionFilter "CustomAttribute11 -eq '$SendTag'" | Out-Null
      Write-Host "     scope '$SendScope' created"
    }
    if (-not (Get-ManagementRoleAssignment -Role $SendRole -ErrorAction SilentlyContinue | Where-Object { "$($_.RoleAssignee)" -eq $sp.id -and "$($_.CustomResourceScope)" -eq $SendScope })) {
      New-ManagementRoleAssignment -App $AppId -Role $SendRole -CustomResourceScope $SendScope | Out-Null
      Write-Host "     '$SendRole' assigned, limited to $Mailbox"
    }
    else { Write-Host "     '$SendRole' already assigned to this app" }
    Write-Host "     check for $Mailbox (InScope should be True):"
    $check = @(Test-ServicePrincipalAuthorization -Identity $AppId -Resource $Mailbox)
    $check | Format-Table RoleName, GrantedPermissions, InScope -AutoSize | Out-Host
    if (-not ($check | Where-Object { "$($_.InScope)" -eq 'True' -and "$($_.GrantedPermissions)" -match 'Mail\.Read' })) {
      throw "Exchange does not let the app read $Mailbox (see the check above). The web app was not changed."
    }
  }
  finally { Disconnect-ExchangeOnline -Confirm:$false | Out-Null }

  if ($SkipWebApp) {
    Write-Host '4/4  Web app skipped. Whoever manages it sets (neither value is secret):'
    Write-Host "     M365_TENANT_ID=$tid"
    Write-Host "     M365_CLIENT_ID=$AppId"
  }
  else {
    Write-Host "4/4  Settings on the Azure web app $WebApp (the app restarts by itself)"
    Invoke-Az account set --subscription $Subscription | Out-Null # the Gravity BP login already on this PC
    Invoke-Az webapp config appsettings set -g $ResourceGroup -n $WebApp --settings "M365_TENANT_ID=$tid" "M365_CLIENT_ID=$AppId" -o none | Out-Null
    $names = Invoke-Az webapp config appsettings list -g $ResourceGroup -n $WebApp --query '[].name' -o tsv
    if ($names -split "`n" -contains 'M365_CLIENT_SECRET') { Invoke-Az webapp config appsettings delete -g $ResourceGroup -n $WebApp --setting-names M365_CLIENT_SECRET -o none | Out-Null; Write-Host '     old M365_CLIENT_SECRET removed' }
    Write-Host '     M365_TENANT_ID and M365_CLIENT_ID set'
  }

  Write-Host ''
  Write-Host 'Done. Nothing secret was created.'
  Write-Host "  ServeGas tenant : $tid"
  Write-Host "  App (client) id : $AppId"
  Write-Host 'Exchange can take 30 minutes to 2 hours to apply the mailbox permission.'
  Write-Host 'Then, signed in as gn: ERP -> Company Mailbox Sync -> Sync now.'
}
finally {
  if ($before) { & az account set --subscription $before --only-show-errors 2>$null } # back to the default this PC had
}
