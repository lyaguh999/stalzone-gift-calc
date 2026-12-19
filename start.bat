@echo off
chcp 65001 >nul
setlocal

cd /d "%~dp0"

if not exist "backend\.venv\Scripts\python.exe" (
    echo [1/3] Создание виртуального окружения Python...
    python -m venv backend\.venv
    if errorlevel 1 (
        echo Ошибка: не найден Python 3.10+ в PATH.
        pause
        exit /b 1
    )
    echo [2/3] Установка зависимостей...
    backend\.venv\Scripts\python.exe -m pip install --upgrade pip
    backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
    if errorlevel 1 (
        echo Ошибка при установке зависимостей.
        pause
        exit /b 1
    )
)

echo [3/3] Запуск локального сервера Stalzone Gift Calculator...
echo Откройте в браузере: http://127.0.0.1:8000
start "" http://127.0.0.1:8000
backend\.venv\Scripts\python.exe -m uvicorn main:app --app-dir backend --host 127.0.0.1 --port 8000
