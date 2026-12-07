param(
    [Parameter(Mandatory=$true)][string]$ConfigPath,
    [Parameter(Mandatory=$true)][string]$BridgeSource,
    [Parameter(Mandatory=$true)][string]$BridgeExe,
    [Parameter(Mandatory=$true)][string]$LogPath,
    [string]$Extensions = "",
    [string]$Tooling = "",
    [switch]$PersistTooling,
    [string[]]$WriteRoots = @()
)
$ErrorActionPreference='Stop'
$staged = $null
$stagedConfig = $null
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
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
    $staged = Join-Path ([IO.Path]::GetDirectoryName($BridgeExe)) ('pi-subagent-' + [guid]::NewGuid().ToString('N') + '.exe')
    & $compiler /nologo /target:exe ("/out:" + $staged) $BridgeSource
    if ($LASTEXITCODE) { throw 'Unable to compile the AppContainer bridge' }
    $packageSid = (& $staged --setup-profile | Out-String).Trim()
    if ($LASTEXITCODE -or $packageSid -notmatch '^S-1-15-2-(\d+-){6}\d+$') { throw 'Unable to register the application profile' }
    $readRoots = @($Tooling, $Extensions) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) }
    if ($readRoots) {
        & $staged --setup-runtime @readRoots
        if ($LASTEXITCODE) { throw 'Unable to provision read access to Pi runtime files' }
    }
    if ($WriteRoots) {
        foreach ($root in $WriteRoots) {
            if (-not (Test-Path -LiteralPath $root)) { New-Item -ItemType Directory -Path $root -Force | Out-Null }
            # 显式写根：一次性递归授 M（含子树）；运行时只加根，新文件靠继承。
            & icacls $root /grant ('*' + $packageSid + ':(OI)(CI)M') /T | Out-Null
            if ($LASTEXITCODE) { throw ('Unable to grant write access: ' + $root) }
        }
    }
    $check = Join-Path $env:SystemRoot 'System32\CheckNetIsolation.exe'
    $allowed = (& $check LoopbackExempt -s | Out-String)
    if ($LASTEXITCODE -or $allowed -notmatch [regex]::Escape($packageSid)) {
        # Only the signed Windows utility runs elevated. It receives a package SID.
        $rule = Start-Process -FilePath $check -ArgumentList @('LoopbackExempt','-a',('-p='+$packageSid)) -Verb RunAs -Wait -PassThru -WindowStyle Hidden
        if ($rule.ExitCode) { throw 'Unable to enable local model endpoints for this package' }
    }
    Install-File $staged $BridgeExe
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
