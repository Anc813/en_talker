@echo off
rem Talker Project - Local Backend (Gemma 4 + Kokoro TTS)
rem Starts the FastAPI server with self-signed HTTPS so microphone access
rem works in the browser. Run run_gemma.bat first to start the LLM.

cd /d "%~dp0"
uv run python server.py

pause
