# Mis Gastos

App de control de gastos personales para iPhone. PWA (Progressive Web App) sin backend: todos los datos se guardan localmente en el dispositivo con IndexedDB.

## Características (v1)

- Dashboard con saldo total y movimientos recientes
- Cuentas ilimitadas: efectivo, débito, crédito (límite, disponible, gastado, corte y pago con calendario), cuentas con rendimiento (cálculo de interés diario/mensual)
- Registro rápido con el botón +: teclado de monto, comercios frecuentes y cuenta/categoría sugeridas según tu historial
- Registro desde capturas de notificaciones (una o varias a la vez) y por dictado
- Transacciones (gasto/ingreso/transferencia) con categoría, nota y marca de "pago domiciliado"
- Categorías predeterminadas + personalizadas + subcategorías
- Presupuestos por categoría con alertas al 80% y 100%
- Calendario de pagos (tarjetas de crédito + domiciliados recurrentes)
- Reportes: gasto por categoría del mes + control total de ahorro
- Importar movimientos desde el estado de cuenta en PDF (Banamex tarjeta de crédito por ahora): se lee en el teléfono, se revisa antes de guardar y no altera el saldo
- Respaldo manual (exportar/importar JSON)
- Instalable en pantalla de inicio de iPhone

## Instalar en iPhone

1. Abre la URL de GitHub Pages en Safari.
2. Toca el ícono de compartir.
3. Elige "Agregar a pantalla de inicio".

## Desarrollo local

No requiere build ni dependencias. Sirve la carpeta con cualquier servidor estático, por ejemplo:

```
python3 -m http.server 8000
```

y abre `http://localhost:8000`.

## Pruebas y revisión

- `node tests/run.js` — pruebas automáticas (reglas de importación, lector de BBVA, archivos cargados y caché sin conexión). No necesita instalar nada.
- `NODE_PATH=…/node_modules node tests/smoke.js` — dibuja los paneles de la revisión con un navegador simulado (necesita `jsdom`; se omite si no está).
- `NODE_PATH=…/node_modules node tests/backup.js` — restauración segura de respaldos: validación, atomicidad, copia automática, diario de restauración (fotos), generación (fencing) y coordinación con las tareas automáticas, con datos inventados (necesita `fake-indexeddb`; se omite si no está).
- `NODE_PATH=…/node_modules node tests/balances.js` — atomicidad de movimientos y saldos (`DB.batch`): fallas inyectadas entre pasos y dos pestañas con conexiones independientes, con datos inventados (necesita `fake-indexeddb`).
- `bash scripts/lint.sh` — busca nombres usados pero no definidos (el error típico al mover código entre archivos). Necesita `eslint@9` y `globals` (`NODE_PATH` apuntando a su `node_modules`).
- Importación de estados de cuenta: `js/views/import-statement.js` (pantalla) + `js/views/import/` (`rules.js` reglas puras, `save.js` guardado, `sheets.js` hojas de ayuda, `row-panels.js` paneles de cada movimiento, `pdf.js` lectura del PDF).
- `bash scripts/install-hooks.sh` — instala el hook `pre-commit` que bloquea commits con datos personales (tarjetas, CLABE, RFC, correos y los términos de tu lista privada en `~/.config/gastos/privacy-terms.txt`). Hay que correrlo una vez por cada copia del repositorio; la configuración de git no viaja con el código. Los datos de prueba deben ser siempre inventados.
