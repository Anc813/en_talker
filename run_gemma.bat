@echo off
rem Talker Project Gemma 4 12B local server execution batch script
rem Optimized for RTX 4070 (12GB VRAM)

rem Key optimizations made for VRAM:
rem 1. Reduced context length (-c) to 16384 (plenty for conversation, saves ~4-6GB VRAM)
rem 2. Enabled quantized KV Cache (--cache-type-k q4_0 --cache-type-v q4_0)
rem 3. Runs from w:\Progs\talker but executes llama-server from M:\ML\llama\

"M:\ML\llama\llama-server.exe" ^
  -b 1024 ^
  -ub 1024 ^
  -m "W:\gemma-4-12B-it-qat-UD-Q4_K_XL.gguf" ^
  -ngl 99 ^
  -fa on ^
  -np 1 ^
  -c 16384 ^
  --cache-type-k q4_0 ^
  --cache-type-v q4_0 ^
  --no-warmup ^
  --host 0.0.0.0 ^
  --port 8080 ^
  --metrics ^
  --jinja ^
  --mmproj "W:\gemma4-12b-mmproj-BF16.gguf" ^
  --image-min-tokens 1120 ^
  --image-max-tokens 1120 ^
  --mtmd-batch-max-tokens 1120 ^
  --spec-type draft-mtp ^
  --spec-draft-n-max 4 ^
  -md "W:\mtp-gemma-4-12B-it.gguf" ^
  --repeat-penalty 1.1 ^
  --repeat-last-n 64 ^
  --reasoning off ^
  --chat-template-kwargs "{\"enable_thinking\":false}"

pause
