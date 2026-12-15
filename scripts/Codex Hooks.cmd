@echo off
setlocal DisableDelayedExpansion
rem SPDX-License-Identifier: AGPL-3.0-only
"%~dp0runtime\node.exe" "%~dp0hub\codex-hooks.mjs" menu
set "result=%errorlevel%"
pause
exit /b %result%
