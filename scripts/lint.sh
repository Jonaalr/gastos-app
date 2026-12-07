#!/usr/bin/env bash
# Busca nombres usados pero no definidos (el error típico al mover código entre archivos).
# Uso: bash scripts/lint.sh   (necesita eslint: npm i -g eslint@9 globals, o NODE_PATH con ambos)
set -e
cd "$(dirname "$0")/.."
NODE_PATH="${NODE_PATH:-/tmp/lint/node_modules}" node scripts/lint-undef.js
