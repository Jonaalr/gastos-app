#!/usr/bin/env bash
# Instala el hook pre-commit de privacidad en ESTE clon del repositorio.
# Hay que correrlo una vez en cada computadora donde clones el proyecto: la configuración de git no viaja con el repo.
#   Uso:  bash scripts/install-hooks.sh
set -e
cd "$(dirname "$0")/.."
chmod +x scripts/check-privacy.sh scripts/hooks/pre-commit
git config core.hooksPath scripts/hooks
echo "Hook pre-commit instalado (core.hooksPath = scripts/hooks)."

# Lista PRIVADA de datos tuyos (nombres, terminaciones de tarjeta, números de cliente…). Vive fuera del repositorio.
TERMS="${GASTOS_PRIVACY_TERMS:-$HOME/.config/gastos/privacy-terms.txt}"
if [ ! -f "$TERMS" ]; then
  mkdir -p "$(dirname "$TERMS")"
  printf '%s\n' "# Una palabra o frase por línea. Las líneas que empiezan con # se ignoran." "# Escribe aquí tus datos reales (nombre, apellidos, últimos dígitos, número de cliente…)." "# Este archivo NO se sube a GitHub." > "$TERMS"
  echo "Creé la lista privada vacía en $TERMS — agrega tus datos ahí."
else
  echo "Lista privada encontrada en $TERMS"
fi
