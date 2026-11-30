' Run a .bat file without showing a black window (used by Task Scheduler)
' Usage: wscript.exe run-hidden.vbs run-price.bat
Dim sh, fso, dir
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
sh.Run "cmd /c """ & dir & "\" & WScript.Arguments(0) & """", 0, True
