@echo off
rem Called by Task Scheduler at logon. Starts run-startup-body.bat hidden (no black window) and closes at once.
cd /d "%~dp0"
start "" wscript.exe "%~dp0run-hidden.vbs" run-startup-body.bat
