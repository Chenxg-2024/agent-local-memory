@echo off
where node >nul 2>nul
if errorlevel 1 goto bundled
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=5)?0:1)" >nul 2>nul
if errorlevel 1 goto bundled
node "%~dp0engine\mcp-http.mjs" --port 8765
goto :eof
:bundled
if not exist "%~dp0runtime\win32-x64\node.exe" goto missing
"%~dp0runtime\win32-x64\node.exe" "%~dp0engine\mcp-http.mjs" --port 8765
goto :eof
:missing
echo [agent-memory] Node.js 22.5+ not found and bundled runtime is missing. 1>&2
exit /b 1
