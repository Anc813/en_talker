@echo off
rem Talker Project - Cloud Provider Backend
rem Starts the FastAPI proxy server (Gemini + Fish Audio) with self-signed HTTPS
rem so microphone access works in the browser.

cd /d "%~dp0"
uv run python server.py

pause
