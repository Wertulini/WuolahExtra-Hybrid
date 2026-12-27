# WuolahExtra (Smart Hybrid)

![Release](https://img.shields.io/github/v/release/Wertulini/WuolahExtra-Hybrid?style=flat-square) ![License](https://img.shields.io/github/license/Wertulini/WuolahExtra-Hybrid?style=flat-square) ![Violentmonkey](https://img.shields.io/badge/Violentmonkey-compatible-orange?style=flat-square)

Fork modificado de [WuolahExtra](https://codeberg.org/ferreiro/WuolahExtra) (originalmente en [GitHub](https://github.com/pablouser1/WuolahExtra), creado por **Pablo Ferreiro**) que añade:

- **Intercepción directa de `POST /v2/download`**: funciona con el flujo de URLs firmadas de Wuolah (además de mantener respaldo para descargas vía `Blob`).
- **Nombre de archivo limpio**: recupera el nombre real desde `response-content-disposition` y elimina el prefijo `wuolah-free-`.
- **Pipeline `hybrid` (por defecto)**:
  1. Espera de forma segura a que `gulagcleaner_wasm` esté listo.
  2. Ejecuta **`gulagcleaner_wasm` normal** y valida el PDF resultante.
  3. Si falla o no altera nada, reintenta automáticamente con **`force_naive = true`**.
  4. Pasa una **auditoría conservadora post-limpieza** con `pdf-lib` para cazar anuncios completos rezagados.
  5. Si el WASM falla, usa **`smart_pdflib`** como respaldo (y si todo fallase, entrega el PDF original).
- **Correcciones en Chromium/Brave y descargas**: respaldo `GM.xmlHttpRequest` ante CORS, *duck-typing* en `objectURLWrapper`, ZIPs de carpetas como `Blob`, revocación diferida y avisos flotantes (*toast*).

## Instalación rápida (Firefox / Brave / Chrome / Edge)

1. Instala **[Violentmonkey](https://violentmonkey.github.io/)**.
   - *En Chrome/Brave/Edge:* abre `chrome://extensions`, entra en los detalles de **Violentmonkey** y activa **Permitir scripts de usuario** (o el **Modo desarrollador**).
2. *(Si tenías el `WuolahExtra` original)*: desactívalo o elimínalo.
3. **[Haz clic aquí para instalar WuolahExtra (Smart Hybrid)](https://github.com/Wertulini/WuolahExtra-Hybrid/releases/latest/download/WuolahExtra-SmartHybrid.user.js)**
4. Entra en `https://wuolah.com` y recarga (`F5`).
5. Abre **Violentmonkey -> WuolahExtra (Smart Hybrid) -> Config** y comprueba que **Método de limpieza de PDF** esté en **`hybrid`**.

## Modos disponibles en `Config`

| Modo | Qué hace |
|---|---|
| `hybrid` *(recomendado)* | `gulag` -> `gulag_naive` -> auditoría `pdf-lib` -> fallback `smart_pdflib` |
| `gulag` | Solo `gulagcleaner_wasm` estándar (con `try/catch`) |
| `gulag_naive` | Solo `gulagcleaner_wasm` con `force_naive = true` |
| `smart_pdflib` | Heurístico con `pdf-lib` (sin recortar márgenes en L por píxeles) |
| `pdflib` | Solo elimina la portada (pág. 1) |
| `none` | Desactiva la limpieza de PDFs |

## Script de Python opcional (`python-fallback/`)

Si algún PDF está muy alterado o aplanado y quieres limpiarlo en local con análisis visual (OpenCV + PyMuPDF):

```bash
cd python-fallback
python3 -m venv .venv
source .venv/bin/activate      # En Windows: .venv\Scripts\activate
pip install -r requirements.txt
python clean_wuolah.py apuntes.pdf -o apuntes_limpios.pdf
```

## Créditos y licencia

- Proyecto base: **WuolahExtra** de [Pablo Ferreiro](https://codeberg.org/ferreiro/WuolahExtra) (licencia MIT).
- Motor WASM de limpieza: [Gulag Cleaner](https://github.com/YM162/gulagcleaner).
- Librerías en navegador: `pdf-lib`, `jszip`, `GM_config`.

Licencia **MIT** - consulta [`LICENSE`](./LICENSE). Herramienta educativa y de uso personal.
