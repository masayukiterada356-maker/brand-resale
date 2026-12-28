# フリマの自動の予定を作り直す（管理者の権限・パスワードはいりません）
# ・19時の値下げ：PCがスリープ中で時刻を過ぎた時は、起きたらすぐ動かす。止まっていても20分ごとに確かめて動かし直す（23:55まで）
# ・夜中1時13分の下書き作成：PCがスリープ中で過ぎた時は、起きたら動かす
# ・再出品：30分ごとにアプリに聞いて、フリマごとに決めた時刻を過ぎていたら動かす
# 使い方：powershell -ExecutionPolicy Bypass -File C:\flea-agent\fix-tasks.ps1
$ErrorActionPreference = "Stop"
$dir = $PSScriptRoot
$vbs = Join-Path $dir "run-hidden.vbs"

$set = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 6)

# 値下げ：毎日19:00、そこから20分ごとに4時間55分くり返す
$a1 = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`" run-price.bat" -WorkingDirectory $dir
$t1 = New-ScheduledTaskTrigger -Daily -At "19:00"
$rep = New-ScheduledTaskTrigger -Once -At "19:00" -RepetitionInterval (New-TimeSpan -Minutes 20) -RepetitionDuration (New-TimeSpan -Hours 4 -Minutes 55)
$t1.Repetition = $rep.Repetition
Register-ScheduledTask -TaskName "フリマ値下げ" -Action $a1 -Trigger $t1 -Settings $set -Force | Out-Null
Write-Host "成功：フリマ値下げ（19:00〜、スリープで過ぎても起きたら動く・20分ごとに確かめる）"

# 下書き作成：毎日1:13
$a2 = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`" run.bat" -WorkingDirectory $dir
$t2 = New-ScheduledTaskTrigger -Daily -At "01:13"
Register-ScheduledTask -TaskName "フリマ下書き作成" -Action $a2 -Trigger $t2 -Settings $set -Force | Out-Null
Write-Host "成功：フリマ下書き作成（1:13、スリープで過ぎても起きたら動く）"

# 再出品：毎日0:05から30分ごと（決めた時刻を過ぎたフリマだけ、アプリが渡す）
$a3 = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`" run-relist.bat" -WorkingDirectory $dir
$t3 = New-ScheduledTaskTrigger -Daily -At "00:05"
$rep3 = New-ScheduledTaskTrigger -Once -At "00:05" -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Hours 23 -Minutes 50)
$t3.Repetition = $rep3.Repetition
Register-ScheduledTask -TaskName "フリマ再出品" -Action $a3 -Trigger $t3 -Settings $set -Force | Out-Null
Write-Host "成功：フリマ再出品（30分ごとに確かめて、決めた時刻を過ぎたフリマだけ動く）"
