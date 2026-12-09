<#
  Plugin - silent auto-updater (runs from a hidden scheduled task; NO user UI).

  Registered by install.ps1 and run on a timer (~every 10 min):
    * service install  -> the task runs as SYSTEM, so it can write Program Files
      and restart the Windows service (which relaunches the new agent into the
      user session).
    * per-user install  -> the task runs as the user, who owns %LOCALAPPDATA% and
      relaunches the agent directly.

  It asks the backend what the current agent build is (/timeclock/agent/manifest,
  device-token auth). If that's newer than what this PC runs, it downloads the
  bundle, verifies its sha256, swaps the files, and restarts - all with no window
  and no clicks. Any failure is logged and non-fatal: the existing agent keeps
  running, and the next run tries again. It never touches the C# service binary.

  Usage (from the scheduled task):
    updater.ps1 -InstallDir <dir> -Mode <service|user> -TokenFile <path> -ApiBase <url>
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [string] $InstallDir,
  [Parameter(Mandatory = $true)] [ValidateSet('service', 'user')] [string] $Mode,
  [Parameter(Mandatory = $true)] [string] $TokenFile,
  [Parameter(Mandatory = $true)] [string] $ApiBase
)

$ErrorActionPreference = 'Stop'
$APP = 'Plugin'
$EXE = "$APP.exe"
$LogDir = Join-Path $env:PROGRAMDATA $APP
$LogFile = Join-Path $LogDir 'updater.log'
$LiveMarker = Join-Path $LogDir 'live.active'

function Log($m) {
  try {
    if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Move-Item $LogFile "$LogFile.1" -Force }
    Add-Content -Path $LogFile -Value ("{0}  {1}" -f (Get-Date).ToString('s'), $m)
  } catch { }
}

# "0.8.4" vs "0.8.3" -> +1/-1/0. Missing components count as 0, so "0.8.4" and
# "0.8.4.0" compare equal. Non-numeric or empty inputs sort as lowest.
function Compare-Version($a, $b) {
  $pa = @(); $pb = @()
  foreach ($x in ($a -split '\.')) { $n = 0; [void][int]::TryParse($x, [ref]$n); $pa += $n }
  foreach ($x in ($b -split '\.')) { $n = 0; [void][int]::TryParse($x, [ref]$n); $pb += $n }
  $len = [Math]::Max($pa.Count, $pb.Count)
  for ($i = 0; $i -lt $len; $i++) {
    $va = if ($i -lt $pa.Count) { $pa[$i] } else { 0 }
    $vb = if ($i -lt $pb.Count) { $pb[$i] } else { 0 }
    if ($va -gt $vb) { return 1 }
    if ($va -lt $vb) { return -1 }
  }
  return 0
}

# A bundle may only come from Nexus's own Supabase storage, over https, from the
# agent-dist bucket the release pipeline uploads to (agent-release.yml).
function Test-BundleUrl($u) {
  try { $uri = [Uri]$u } catch { return $false }
  if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $uri.UserInfo) { return $false }
  if (-not $uri.IsDefaultPort) { return $false }
  if ($uri.Host -notmatch '^[a-z0-9]{20}\.supabase\.co$') { return $false }
  return $uri.AbsolutePath.StartsWith('/storage/v1/object/public/agent-dist/') -and $uri.AbsolutePath -notmatch '\.\.'
}

# How long one update has been held back by the live-session marker. Kept in the
# registry - HKLM on a service install, which a standard user cannot write - so
# the clock cannot be reset by whoever plants the marker.
$DeferKey = if ($Mode -eq 'service') { 'HKLM:\SOFTWARE\Plugin\Updater' } else { 'HKCU:\Software\Plugin\Updater' }
$MaxDeferMin = 120
function Get-DeferState {
  try {
    $p = Get-ItemProperty -Path $DeferKey -ErrorAction Stop
    if ($p.DeferTarget -and $p.DeferSinceMs) { return @{ Target = [string]$p.DeferTarget; SinceMs = [long]$p.DeferSinceMs } }
  } catch { }
  return $null
}
function Set-DeferState($t, $ms) {
  try {
    if (-not (Test-Path $DeferKey)) { New-Item -Path $DeferKey -Force | Out-Null }
    Set-ItemProperty -Path $DeferKey -Name DeferTarget -Value ([string]$t)
    Set-ItemProperty -Path $DeferKey -Name DeferSinceMs -Value ([string]$ms)
  } catch { }
}
function Clear-DeferState {
  try { Remove-ItemProperty -Path $DeferKey -Name DeferTarget, DeferSinceMs -ErrorAction SilentlyContinue } catch { }
}

# Only one updater at a time (the timer could overlap a slow download).
$mutex = New-Object System.Threading.Mutex($false, 'Global\PluginUpdater')
if (-not $mutex.WaitOne(0)) { Log 'another updater run is active; skipping'; return }

$stage = $null
try {
  # ── Identity + current state ────────────────────────────────────────────────
  if (-not (Test-Path $TokenFile)) { Log "no token at $TokenFile; skipping"; return }
  $token = (Get-Content -Path $TokenFile -Raw).Trim()
  if (-not $token) { Log 'empty token; skipping'; return }

  $agentExe = Join-Path $InstallDir $EXE
  if (-not (Test-Path $agentExe)) { Log "installed agent not found at $agentExe; skipping"; return }
  $installed = (Get-Item $agentExe).VersionInfo.ProductVersion
  if (-not $installed) { $installed = '0.0.0' }
  $installed = ($installed -split '[^0-9.]')[0]   # trim any build suffix

  # ── Ask the backend what the target build is ────────────────────────────────
  $api = $ApiBase.TrimEnd('/')
  $old = $ProgressPreference; $ProgressPreference = 'SilentlyContinue'
  try {
    $m = Invoke-RestMethod -Method Get -Uri "$api/timeclock/agent/manifest" `
           -Headers @{ 'X-Agent-Token' = $token } -TimeoutSec 30
  } catch { Log "manifest fetch failed: $($_.Exception.Message)"; return }
  finally { $ProgressPreference = $old }

  $target = ([string]$m.version).Trim()
  if (-not $target) { Log 'auto-update disabled (no target version)'; return }
  if ((Compare-Version $target $installed) -le 0) { Log "up to date ($installed >= $target)"; return }
  $bundle = ([string]$m.bundleUrl).Trim()
  if (-not $bundle) { Log 'target set but no bundle URL; skipping'; return }
  $sha = ([string]$m.sha256).Trim()
  # This task runs as SYSTEM on a service install, so what it downloads runs with
  # full control of the PC. Never install without a hash, and only from our own
  # storage over https (the API refuses to publish anything else, too).
  if ($sha -notmatch '^[0-9a-fA-F]{64}$') { Log "manifest sha256 missing or malformed; refusing to install $target"; return }
  if (-not (Test-BundleUrl $bundle)) { Log "bundle URL is not https on Nexus storage ($bundle); refusing to install $target"; return }

  # ── Don't interrupt a live view / remote-control session ────────────────────
  # The marker sits in a folder every user can write, so it is only a courtesy:
  # one target is held back for at most $MaxDeferMin minutes in all, then it
  # installs anyway - a planted marker cannot postpone an update forever.
  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $liveNow = $false
  if (Test-Path $LiveMarker) {
    try {
      $stampMs = [long]((Get-Content -Path $LiveMarker -Raw).Trim())
      $ageSec = ($nowMs - $stampMs) / 1000
      if ($ageSec -ge 0 -and $ageSec -lt 180) { $liveNow = $true }
    } catch { }
  }
  if ($liveNow) {
    $held = Get-DeferState
    if (-not $held -or $held.Target -ne $target) { Set-DeferState $target $nowMs; $held = @{ Target = $target; SinceMs = $nowMs } }
    $heldMin = ($nowMs - [long]$held.SinceMs) / 60000
    if ($heldMin -ge 0 -and $heldMin -lt $MaxDeferMin) { Log "live session active; deferring update to $target"; return }
    Log ("live session marker has held {0} for {1:N0} min; updating anyway" -f $target, $heldMin)
  }

  Log "update available: $installed -> $target; downloading $bundle"

  # ── Download + verify ───────────────────────────────────────────────────────
  $stage = Join-Path $env:TEMP ("nexus-update-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  $zip = Join-Path $stage 'agent.zip'
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -UseBasicParsing -Uri $bundle -OutFile $zip
  $ProgressPreference = $old
  # Verify BEFORE anything is extracted or copied.
  $got = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash
  if ($got -ne $sha.ToUpper()) { Log "sha256 mismatch (got $got, want $sha); aborting"; return }
  Log 'sha256 verified'
  # TODO(code signing): once a Windows code-signing certificate exists, also
  # require a valid Authenticode signature from it on the extracted Plugin.exe
  # (Get-AuthenticodeSignature, Status Valid, pinned signer thumbprint) before
  # the swap. See desktop-agent/README.md "Code signing".

  # ── Extract + locate the new agent root ─────────────────────────────────────
  $ex = Join-Path $stage 'x'
  New-Item -ItemType Directory -Force -Path $ex | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $ex)
  $srcRoot = $ex
  if (-not (Test-Path (Join-Path $srcRoot $EXE))) {
    $hit = Get-ChildItem -Path $ex -Recurse -Filter $EXE -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $hit) { Log "new bundle has no $EXE; aborting"; return }
    $srcRoot = $hit.Directory.FullName
  }

  # ── Stop, swap, restart ─────────────────────────────────────────────────────
  # Stop first so no file is locked. In service mode we stop the SERVICE (which
  # kills its agent) so it won't respawn the OLD agent mid-copy; after the swap we
  # start it and it launches the NEW agent. In user mode we just kill + relaunch.
  if ($Mode -eq 'service') {
    Log 'stopping service for swap'
    & sc.exe stop $APP | Out-Null
    Start-Sleep -Seconds 3
  }
  Get-Process -Name $APP -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800

  Log "installing $target into $InstallDir"
  $rc = (Start-Process robocopy -ArgumentList @("`"$srcRoot`"", "`"$InstallDir`"", '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:2', '/W:2') -Wait -PassThru -WindowStyle Hidden).ExitCode
  if ($rc -ge 8) { Log "robocopy failed ($rc)"; }   # fall through and still (re)start something

  if ($Mode -eq 'service') {
    & sc.exe start $APP | Out-Null
    Log 'service restarted; it will relaunch the updated agent'
  } else {
    Start-Process -FilePath (Join-Path $InstallDir $EXE) -ArgumentList @('--background')
    Log 'relaunched updated agent (per-user)'
  }
  Clear-DeferState
  Log "update to $target complete"
}
catch {
  Log "update error: $($_.Exception.Message)"
}
finally {
  try { if ($stage -and (Test-Path $stage)) { Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue } } catch { }
  try { $mutex.ReleaseMutex() | Out-Null } catch { }
  $mutex.Dispose()
}
