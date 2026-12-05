@echo off
rem Builds Arcod Desktop for Windows from a *remote shell* (OpenSSH) where Windows refuses to
rem follow the symlinks Flutter creates for plugins ("untrusted mount point"). In a normal
rem interactive terminal just run:  flutter build windows --release
rem
rem Steps: let Flutter generate the CMake project (its own CMake step fails on the links), swap the
rem links for real copies, then finish the build with CMake directly.
rem Paths below match the build box used during development; adjust for your machine.
set PATH=C:\Users\arcodbuild\flutter\bin;%PATH%
set FLUTTER_SUPPRESS_ANALYTICS=true
set CMAKE="C:\Program Files\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
cd /d %~dp0..
rmdir /s /q windows\flutter\ephemeral 2>nul
call flutter build windows --release > flutter_first.log 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix_plugin_links.ps1"
%CMAKE% -S windows -B build\windows\x64 || exit /b 1
%CMAKE% --build build\windows\x64 --config Release --target INSTALL
echo BUILD_EXIT=%ERRORLEVEL%
