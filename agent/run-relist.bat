@echo off
rem Called by Task Scheduler every 30 min. Relists only when the app says the time has come. Log: logs\relist.log
cd /d "%~dp0"
if not exist logs mkdir logs
node agent.mjs relist >> logs\relist.log 2>&1
