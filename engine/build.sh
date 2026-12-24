#!/usr/bin/env bash
# Builds site/doom.wasm and site/doom.js. Needs emsdk on the PATH (or EMCC set).
set -e
cd "$(dirname "$0")/src"
"${EMCC:-emcc}" *.c -O3 -fwrapv -fno-strict-aliasing -std=gnu89 -w \
  -DDOOMGENERIC_RESX=320 -DDOOMGENERIC_RESY=200 \
  -sEMULATE_FUNCTION_POINTER_CASTS=1 -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=1048576 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createDoom -sENVIRONMENT=web,node \
  -sEXPORTED_RUNTIME_METHODS=FS,ccall,HEAP16,HEAPU8,HEAP32 \
  -sEXPORTED_FUNCTIONS=_malloc,_free -sINVOKE_RUN=0 --no-entry \
  -o ../../site/doom.js
ls -la ../../site
