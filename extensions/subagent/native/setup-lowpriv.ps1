param(
    [Parameter(Mandatory=$true)][string]$ConfigPath,
    [Parameter(Mandatory=$true)][string]$BridgeSource,
    [Parameter(Mandatory=$true)][string]$BridgeExe,
    [string]$BridgeVersion = "",
    [Parameter(Mandatory=$true)][string]$LogPath,
    [string]$Extensions = "",
    [string]$Tooling = "",
    [switch]$PersistTooling,
    [string[]]$WriteRoots = @()
)
$ErrorActionPreference='Stop'
$staged = $null
$stagedConfig = $null
$reuse = $false
$bridge = $null
function Install-File([string]$Source, [string]$Destination) {
    if ([IO.File]::Exists($Destination)) {
        # Windows PowerShell 5 converts $null to an empty string in File.Replace.
        [IO.File]::Replace($Source, $Destination, [System.Management.Automation.Language.NullString]::Value)
    } else {
        [IO.File]::Move($Source, $Destination)
    }
}
try {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($ConfigPath)) | Out-Null
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($BridgeExe)) | Out-Null
    # Reuse the shipped bridge when its version matches; csc is not required.
    # Otherwise compile a fresh binary.
    if ($BridgeVersion -and (Test-Path -LiteralPath $BridgeExe)) {
        $currentVersion = (& $BridgeExe --lease-version 2>$null | Out-String).Trim()
        if (-not $LASTEXITCODE -and $currentVersion -eq $BridgeVersion) {
            $reuse = $true
            $bridge = $BridgeExe
        }
    }
    if (-not $reuse) {
        $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
        if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
        $staged = Join-Path ([IO.Path]::GetDirectoryName($BridgeExe)) ('pi-subagent-' + [guid]::NewGuid().ToString('N') + '.exe')
        & $compiler /nologo /target:exe ("/out:" + $staged) $BridgeSource
        if ($LASTEXITCODE) { throw 'Unable to compile the AppContainer bridge' }
        $bridge = $staged
    }
    $packageSid = (& $bridge --setup-profile | Out-String).Trim()
    if ($LASTEXITCODE -or $packageSid -notmatch '^S-1-15-2-(\d+-){6}\d+$') { throw 'Unable to register the application profile' }
    $runtimeRoots = @(@($Tooling, $Extensions) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) })
    if ($runtimeRoots) {
        foreach ($root in $runtimeRoots) {
            & $bridge --setup-runtime $root
            if ($LASTEXITCODE) { throw 'Unable to provision read access to Pi runtime files' }
        }
    }
    # Read-all: grant read/traverse on the user profile and fixed drive roots; writes still go through WriteRoots only.
    # Drive-root ACLs need admin; the user profile grant is batched into the same elevated script to avoid extra UAC prompts.
    $readAll = @($env:USERPROFILE)
    $readAll += @([System.IO.DriveInfo]::GetDrives() |
        Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed -and $_.IsReady } |
        ForEach-Object { $_.RootDirectory.FullName })
    $readAll = @($readAll | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique)

    # Non-NTFS volumes (exFAT/fat32) have no security descriptors: icacls there is a no-op that can
    # stall for minutes, so detect and skip them up front (SETUP_SKIP= reports them to the UI).
    # Roots that already carry the grant are skipped too, which keeps repeat runs UAC-free.
    function Get-RootFs([string]$root) {
        $letter = $root.Substring(0, 1)
        $fs = $null
        try { $fs = (Get-Volume -DriveLetter $letter -ErrorAction Stop | Select-Object -First 1).FileSystem } catch { }
        if (-not $fs) { try { $fs = [IO.DriveInfo]::new($letter + ':').FileSystem } catch { } }
        return $fs
    }
    function Test-RootGranted([string]$root, [string]$sid) {
        try {
            $sd = [IO.Directory]::GetAccessControl($root)
            foreach ($rule in $sd.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
                if ($rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid) { return $true }
            }
        } catch { }
        return $false
    }
    $grantTargets = @()
    foreach ($root in $readAll) {
        $fs = Get-RootFs $root
        if ($fs -and $fs -ine 'NTFS') {
            Write-Output ('SETUP_SKIP=' + $root + '|' + $fs)
            continue
        }
        if (Test-RootGranted $root $packageSid) { continue }
        $grantTargets += $root
    }
    if ($grantTargets.Count -gt 0) {
        $grantScript = Join-Path $env:TEMP ('pi-subagent-read-' + [guid]::NewGuid().ToString('N') + '.ps1')
        try {
            $lines = @('$ErrorActionPreference="Continue"', '$ok = 0')
            foreach ($root in $grantTargets) {
                # Watchdog: a wedged drive must not hang the elevated step; each icacls is capped.
                $argline = "'" + '"' + $root + '"' + ' /grant *' + $packageSid + ':(OI)(CI)RX' + "'"
                $lines += ('$p = Start-Process -FilePath icacls -ArgumentList ' + $argline + ' -PassThru -WindowStyle Hidden')
                $lines += '$done = $p.WaitForExit(45000)'
                $lines += ('if (-not $done) { $p.Kill(); Write-Warning "read grant timed out: ' + $root + '" }')
                $lines += ('elseif ($p.ExitCode) { Write-Warning "read grant failed: ' + $root + '" } else { $ok++ }')
            }
            $lines += 'if ($ok -eq 0) { exit 1 }'
            [IO.File]::WriteAllLines($grantScript, $lines, (New-Object System.Text.UTF8Encoding($false)))
            $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
            if ($isAdmin) {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $grantScript
                if ($LASTEXITCODE) { throw 'Unable to grant read access to user files and drive roots' }
            } else {
                $grant = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden `
                    -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $grantScript)
                if ($grant.ExitCode) { throw 'Unable to grant read access to user files and drive roots' }
            }
        } finally {
            if ([IO.File]::Exists($grantScript)) { [IO.File]::Delete($grantScript) }
        }
    }
    if ($WriteRoots) {
        foreach ($root in $WriteRoots) {
            $wfs = Get-RootFs $root
            if ($wfs -and $wfs -ine 'NTFS') {
                # A non-NTFS write root cannot hold the ACL; a recursive icacls would just stall.
                Write-Output ('SETUP_SKIP=' + $root + '|' + $wfs)
                continue
            }
            if (-not (Test-Path -LiteralPath $root)) { New-Item -ItemType Directory -Path $root -Force | Out-Null }
            # Explicit write roots: grant M recursively once; runtime only adds the root and relies on inheritance.
            # The watchdog keeps a wedged or very large volume from hanging the whole setup.
            $warg = "'" + '"' + $root + '"' + ' /grant *' + $packageSid + ':(OI)(CI)M /T' + "'"
            $wp = Start-Process -FilePath icacls -ArgumentList $warg -PassThru -WindowStyle Hidden
            if (-not $wp.WaitForExit(150000)) { $wp.Kill(); throw ('write grant timed out: ' + $root) }
            if ($wp.ExitCode) { throw ('Unable to grant write access: ' + $root + ' (exit ' + $wp.ExitCode + ')') }
        }
    }
    $check = Join-Path $env:SystemRoot 'System32\CheckNetIsolation.exe'
    $allowed = (& $check LoopbackExempt -s | Out-String)
    if ($LASTEXITCODE -or $allowed -notmatch [regex]::Escape($packageSid)) {
        # Only the signed Windows utility runs elevated. It receives a package SID.
        $rule = Start-Process -FilePath $check -ArgumentList @('LoopbackExempt','-a',('-p='+$packageSid)) -Verb RunAs -Wait -PassThru -WindowStyle Hidden
        if ($rule.ExitCode) { throw 'Unable to enable local model endpoints for this package' }
    }
    if (-not $reuse) { Install-File $staged $BridgeExe }
    $config = [ordered]@{ bridge=$BridgeExe }
    if ($PersistTooling -and $Tooling) { $config.tooling = $Tooling }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $stagedConfig = $ConfigPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    [IO.File]::WriteAllText($stagedConfig, ($config | ConvertTo-Json), $utf8)
    Install-File $stagedConfig $ConfigPath
    Add-Content -LiteralPath $LogPath -Value ('{0:o} AppContainer ready' -f (Get-Date)) -Encoding UTF8
    'SETUP_OK=1'
} catch {
    Add-Content -LiteralPath $LogPath -Value $_.Exception.Message -Encoding UTF8
    Write-Output ('SETUP_ERROR='+$_.Exception.Message)
    exit 2
} finally {
    if ($stagedConfig -and [IO.File]::Exists($stagedConfig)) { [IO.File]::Delete($stagedConfig) }
    if ($staged -and [IO.File]::Exists($staged)) { [IO.File]::Delete($staged) }
}
