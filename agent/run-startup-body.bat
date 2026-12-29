@echo off
rem Body of run-startup.bat (runs hidden): 1) stop-check for sold items 2) relist (finish leftovers / in-window) 3) catch up price drops
cd /d "%~dp0"
if not exist logs mkdir logs
node agent.mjs check-stops >> logs\startup.log 2>&1
node agent.mjs relist >> logs\relist.log 2>&1
node agent.mjs price >> logs\price.log 2>&1
