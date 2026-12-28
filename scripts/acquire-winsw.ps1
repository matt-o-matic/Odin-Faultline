param(
  [Parameter(Mandatory = $true)][string]$OutputPath
)

$ErrorActionPreference = "Stop"
$version = "v2.12.0"
$expectedSha256 = "05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA"
$target = [System.IO.Path]::GetFullPath($OutputPath)
$parent = [System.IO.Path]::GetDirectoryName($target)
New-Item -ItemType Directory -Path $parent -Force | Out-Null
Invoke-WebRequest -Uri "https://github.com/winsw/winsw/releases/download/$version/WinSW-x64.exe" -OutFile $target
$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash
if ($actual -ne $expectedSha256) {
  throw "WinSW digest mismatch. Expected $expectedSha256, received $actual."
}
Write-Output $target
