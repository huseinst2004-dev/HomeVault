@echo off
chcp 65001 >nul
title خزنة البيت
rem يفتح لوحة التحكم في Chrome بعد ثانيتين (ليكون الخادم قد بدأ)
start "" /min cmd /c "timeout /t 2 >nul & (start "" chrome "http://localhost:8080/admin" 2>nul || start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" "http://localhost:8080/admin" 2>nul || start "" "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" "http://localhost:8080/admin" 2>nul || start "" "%LocalAppData%\Google\Chrome\Application\chrome.exe" "http://localhost:8080/admin")"
node server.js
pause
