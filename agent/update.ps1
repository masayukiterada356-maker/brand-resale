# 自宅PCのプログラムを、アプリから最新にする（config.json の合言葉を使う）
#   使い方：powershell -ExecutionPolicy Bypass -File update.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$c = Get-Content (Join-Path $PSScriptRoot "config.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$h = @{ "x-agent-token" = $c.agentToken }
$list = Invoke-RestMethod -Uri ($c.appUrl + "/api/agent/files") -Headers $h
foreach ($f in $list.files) {
  $dest = Join-Path $PSScriptRoot $f
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  Invoke-WebRequest -UseBasicParsing -Uri ($c.appUrl + "/api/agent/files/" + $f) -Headers $h -OutFile $dest
  Write-Host ("更新しました: " + $f)
}
Write-Host "プログラムを最新にしました。"
