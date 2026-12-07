[CmdletBinding()]
param(
    [string]$OutputPath,
    [string]$CscPath
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $root "lowpriv-bridge.cs"

if (-not $CscPath) {
    $candidates = @(
        (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
        (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            $CscPath = $candidate
            break
        }
    }
}

if (-not $CscPath -or -not (Test-Path -LiteralPath $CscPath)) {
    throw "csc.exe not found; install .NET Framework 4.x or pass -CscPath"
}
if (-not (Test-Path -LiteralPath $source)) {
    throw "source not found: $source"
}
if (-not $OutputPath) {
    $OutputPath = Join-Path $root "lowpriv-bridge.exe"
}

& $CscPath /nologo /target:exe /platform:anycpu /optimize+ "/out:$OutputPath" $source
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

Write-Host "built $OutputPath"
