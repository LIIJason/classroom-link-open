@echo off
setlocal
cd /d "%~dp0"
set "PROJECT_GIT=git.exe"
for /f "delims=" %%G in ('where git.exe 2^>nul') do (
  echo "%%G" | findstr /i /l /c:"\dependencies\native\git\cmd\git.exe" >nul
  if not errorlevel 1 set "PROJECT_GIT=%%G"
)
"%PROJECT_GIT%" --version
"%PROJECT_GIT%" add -- .dockerignore .env.example .gitattributes .gitignore AGENTS.md Dockerfile GLOSSARY.md LICENSE README.md build compose.yaml deploy docs package.json pnpm-lock.yaml pnpm-workspace.yaml public requirements.md scripts server student tests commit-project.cmd
if errorlevel 1 goto failed
if exist ".scratch\" (
  "%PROJECT_GIT%" add -- .scratch
  if errorlevel 1 goto failed
)
"%PROJECT_GIT%" -c user.name=Codex -c user.email=codex@localhost commit -m "feat: implement classroom platform local MVP"
if errorlevel 1 goto failed
"%PROJECT_GIT%" log -1 --oneline
"%PROJECT_GIT%" status --short
echo.
echo Local commit completed.
pause
exit /b 0
:failed
echo.
echo Git failed. Keep this window open and share the error message.
pause
exit /b 1
