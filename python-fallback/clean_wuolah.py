#!/usr/bin/env python3
"""
clean_wuolah.py - Limpiador inteligente de publicidad en PDFs de Wuolah.

Clasifica cada página en:
  - LIMPIA    : Sin publicidad de margen/completa -> se conserva intacta.
  - PARCIAL   : Publicidad en L (arriba + izquierda o arriba + derecha) ->
                recorta exactamente la publi, redacta los restos fuera del recorte
                y reescala vectorialmente al tamaño original del documento.
  - COMPLETA  : Anuncio a página completa -> se elimina.
  - PORTADA   : (pág. 1) Opcionalmente limpia el banner inferior conservando datos/QR.

Funciona aunque el producto anunciado cambie, combinando geometría visual,
perfil base del documento (fuentes, color, pie legal), enlaces, hash perceptual
y marcadores propios de la plataforma.
"""

from __future__ import annotations

import argparse
import math
import re
import statistics
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

import cv2
import pymupdf as fitz
import numpy as np


# Marcadores propios de la INTERFAZ de Wuolah (independientes del producto anunciado)
PLATFORM_AD_PATTERNS = [
    r"\bwuolah\s*news\b",
    r"\bnewsletter\s+semanal\b",
    r"\bsorteo\s+semanal\b",
    r"\bgiveaway\b",
    r"\beliminar\s+la\s+publi\b",
    r"\bdescarga\s+sin\s+publi\b",
    r"\bcon\s+1\s+coin\b",
    r"\bconsigo\s+coins\b",
    r"\bplan\s+turbo\b",
    r"\bplanes\s+pro\b",
    r"\bescanea\s+y\s+participa\b",
    r"\bquitar\s+la\s+publi\b",
    r"\bquita\s+la\s+publi\b",
]

FULL_AD_STRONG_PATTERNS = [
    r"\bwuolah\s*news\b",
    r"\bnewsletter\s+semanal\b",
    r"\bsorteo\s+semanal\b",
    r"\bgiveaway\b",
    r"\bescanea\s+y\s+participa\b",
    r"wuolah\.com/giveaway",
]

COVER_PATTERNS = [
    r"\baccede\s+al\s+documento\s+original\b",
    r"\bgrado\s+en\b",
    r"\bfacultad\s+de\b",
    r"\buniversidad\b",
]

LEGAL_FOOTER_PATTERN = re.compile(r"reservados\s+todos\s+los\s+derechos", re.IGNORECASE)
PROMO_FOOTER_PATTERN = re.compile(
    r"descarga\s+carpetas\s+completas|plan\s+pro\s+y\s+pro\+", re.IGNORECASE
)


@dataclass
class PageFeatures:
    index: int
    width: float
    height: float
    text: str
    text_lower: str
    char_count: int
    fonts: Set[str]
    median_font_size: Optional[float]
    has_legal_footer: bool
    has_promo_footer: bool
    platform_ad_hits: int
    full_ad_strong_hits: int
    promo_links: int
    total_links: int
    max_image_area_ratio: float
    total_image_area_ratio: float
    dhash: int
    saturation_mean: float
    nonwhite_ratio: float
    edge_density: float
    img_rgb: np.ndarray
    partial_crop_px: Optional[Tuple[int, int, int, int]] = None
    partial_score: float = 0.0
    partial_side: str = ""
    full_ad_score: float = 0.0
    label: str = "LIMPIA"
    reasons: List[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Utilidades de imagen y texto
# ---------------------------------------------------------------------------

def render_page_rgb(page: fitz.Page, target_width: int = 720) -> np.ndarray:
    """Renderiza la página a RGB sin alfa con ancho aproximado fijo."""
    zoom = target_width / max(page.rect.width, 1.0)
    mat = fitz.Matrix(zoom, zoom)
    pix = page.get_pixmap(matrix=mat, alpha=False)
    return np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)


def compute_dhash(img_rgb: np.ndarray) -> int:
    """Hash perceptual de 64 bits para detectar anuncios repetidos."""
    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    small = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    diff = small[:, 1:] > small[:, :-1]
    h = 0
    for bit in diff.flatten():
        h = (h << 1) | int(bit)
    return h


def hamming_distance(h1: int, h2: int) -> int:
    return (h1 ^ h2).bit_count()


def count_regex_hits(text_lower: str, patterns: List[str]) -> int:
    return sum(1 for p in patterns if re.search(p, text_lower, re.IGNORECASE))


def extract_font_stats(page: fitz.Page) -> Tuple[Set[str], Optional[float]]:
    """Extrae familias de fuente (normalizadas) y tamaño mediano ponderado."""
    fonts: Set[str] = set()
    sizes: List[float] = []
    d = page.get_text("dict")
    for block in d.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                txt = span.get("text", "").strip()
                if len(txt) < 2:
                    continue
                if LEGAL_FOOTER_PATTERN.search(txt) or PROMO_FOOTER_PATTERN.search(txt):
                    continue
                raw_font = span.get("font", "")
                # Elimina prefijos aleatorios de subset tipo "ABCDEF+Arial-Bold"
                clean_font = raw_font.split("+")[-1].split("-")[0].lower().strip()
                if clean_font:
                    fonts.add(clean_font)
                sz = float(span.get("size", 0))
                if 4.0 <= sz <= 36.0:
                    # Ponderamos por longitud de texto (cap a 40 para no sesgar)
                    sizes.extend([round(sz, 1)] * min(len(txt), 40))
    med = statistics.median(sizes) if sizes else None
    return fonts, med


def get_unrotated_temp_doc(src_doc: fitz.Document, page_index: int) -> fitz.Document:
    """Crea un PDF temporal de 1 página normalizando rotación si existe."""
    tmp = fitz.open()
    tmp.insert_pdf(src_doc, from_page=page_index, to_page=page_index)
    p = tmp[0]
    if p.rotation != 0:
        try:
            p.remove_rotation()
        except Exception:
            pass
    return tmp


# ---------------------------------------------------------------------------
# Detector geométrico exacto de páginas PARCIALMENTE anunciadas (en L)
# ---------------------------------------------------------------------------

def _longest_activity_cut(
    profile: np.ndarray,
    start_frac: float,
    max_frac: float,
    gutter_thresh: float = 0.035,
    min_gutter: int = 5,
    from_end: bool = False,
) -> Optional[int]:
    """
    Dado un perfil 1D de actividad no-blanca (0..1) por fila o columna:
    busca la frontera donde termina una franja publicitaria pegada al borde
    y empieza el canal blanco limpio de la página original incrustada.
    """
    n = len(profile)
    arr = profile[::-1] if from_end else profile

    outer_end = max(3, int(n * start_frac))
    search_max = int(n * max_frac)

    # Confirmamos que realmente hay contenido/fondo pegado al borde exterior
    outer_mean = float(np.mean(arr[:outer_end]))
    outer_p75 = float(np.percentile(arr[:outer_end], 75))
    if outer_mean < 0.035 and outer_p75 < 0.05:
        return None

    # Buscamos una transición clara desde zona activa hacia un canal blanco limpio
    min_cut = int(n * 0.055)
    # Suavizado ligero para no confundir un hueco entre dos letras con el borde real
    kernel = np.ones(3) / 3.0
    smooth = np.convolve(arr, kernel, mode="same")

    # Evaluamos posibles cortes c: exigimos actividad sostenida antes y canal blanco después
    best_cut = None
    best_score = -1.0

    for c in range(min_cut, search_max):
        if c + min_gutter >= n:
            break
        after = arr[c : c + min_gutter]
        after_wide = arr[c : min(n, c + min_gutter * 3)]
        # Exigimos que tras el corte haya una banda realmente blanca
        if float(np.max(after)) > gutter_thresh * 2.2:
            continue
        if float(np.mean(after)) > gutter_thresh:
            continue

        before = arr[:c]
        before_mean = float(np.mean(before))
        before_coverage = float(np.mean(smooth[:c] > 0.025))
        if before_mean < 0.045 or before_coverage < 0.45:
            continue

        # Caída brusca justo en la frontera c
        prev_band = float(np.mean(arr[max(0, c - max(4, min_gutter)) : c]))
        drop = prev_band - float(np.mean(after))
        # Premiamos mayor cobertura de banner antes y mayor blancura/caída después
        score = (drop * 2.0) + (before_coverage * 0.8) + (0.04 - float(np.mean(after_wide))) * 2.0
        if before_coverage > 0.70 and score > best_score:
            best_score = score
            best_cut = c

    # Segundo intento: si el banner tiene fondo blanco con bloques dispersos,
    # permitimos encontrar el primer canal blanco largo seguido de un cambio de textura.
    if best_cut is None:
        # Buscamos de derecha a izquierda dentro de la ventana el último punto
        # donde aún había una línea vertical/horizontal nítida o fondo tintado.
        tinted = np.where(smooth[:search_max] > 0.06)[0]
        if len(tinted) > 0:
            candidate = int(tinted[-1]) + 2
            if min_cut <= candidate < search_max - min_gutter:
                after = arr[candidate : candidate + min_gutter * 2]
                before_cov = float(np.mean(smooth[:candidate] > 0.03))
                if float(np.mean(after)) <= gutter_thresh and before_cov >= 0.40:
                    best_cut = candidate

    if best_cut is None:
        return None
    return (n - best_cut) if from_end else best_cut


def _find_edge_line_cut(
    non_white: np.ndarray,
    axis: int,
    min_frac: float = 0.06,
    max_frac: float = 0.34,
    from_end: bool = False,
) -> Optional[int]:
    """
    Detecta si hay un borde recto continuo (sombra, línea divisoria o límite de
    fondo gris claro) separando el anuncio del lienzo blanco de los apuntes.
    """
    # axis=1 -> perfil por filas (para corte superior/inferior)
    # axis=0 -> perfil por columnas (para corte izquierdo/derecho)
    profile = np.mean(non_white, axis=axis)
    n = len(profile)
    arr = profile[::-1] if from_end else profile

    lo = int(n * min_frac)
    hi = int(n * max_frac)
    # Calculamos derivada negativa (de zona ocupada/tintada -> zona blanca)
    diff = arr[:-1] - arr[1:]

    best_idx = None
    best_val = 0.0
    for i in range(lo, hi):
        # La fila/columna i tiene alta ocupación y las siguientes son muy blancas
        prev_level = float(np.mean(arr[max(0, i - 10) : i + 1]))
        next_level = float(np.mean(arr[i + 1 : min(n, i + 12)]))
        step = prev_level - next_level
        if prev_level >= 0.14 and next_level <= 0.025 and step > best_val:
            # Además verificamos que desde el borde 0 hasta i hay tintado/actividad
            if float(np.mean(arr[: i + 1] > 0.04)) >= 0.65:
                best_val = step
                best_idx = i + 1

    if best_idx is None:
        return None
    return (n - best_idx) if from_end else best_idx


def detect_bottom_legal_strip(non_white: np.ndarray, x0: int, x1: int) -> int:
    """Si hay un pie legal separado por blanco al fondo, devuelve dónde recortar."""
    h = non_white.shape[0]
    sub = non_white[int(h * 0.90) :, x0:x1]
    if sub.size == 0:
        return h
    row_act = np.mean(sub, axis=1)
    # Buscamos un hueco blanco claro entre el final del contenido y el texto del pie
    if float(np.max(row_act[-int(h * 0.045) :])) > 0.01:
        # Buscamos de abajo hacia arriba el final de la franja del pie
        active = np.where(row_act > 0.008)[0]
        if len(active) == 0:
            return h
        # Identificamos bloques continuos de actividad (gap >= 8 px)
        gaps = np.where(np.diff(active) >= 8)[0]
        if len(gaps) > 0:
            last_block_start = active[gaps[-1] + 1]
            cut_rel = last_block_start - 3
            if cut_rel > 0:
                return int(h * 0.90) + cut_rel
        # Si toda la zona inferior >95.5% contiene solo el pie aislado
        elif active[0] > sub.shape[0] * 0.45:
            return int(h * 0.90) + max(0, int(active[0]) - 3)
    return h


def detect_partial_ad_crop(
    img_rgb: np.ndarray,
    text_lower: str,
    median_font_size: Optional[float],
    baseline_font_size: Optional[float],
) -> Tuple[Optional[Tuple[int, int, int, int]], float, str, List[str]]:
    """
    Detecta páginas parcialmente anunciadas con franja superior + lateral
    (izquierda o derecha) y devuelve (crop_px, confianza, lado, razones).
    """
    h, w, _ = img_rgb.shape
    reasons: List[str] = []

    # Umbral estricto (< 247) para capturar fondos grises/pastel muy suaves (ej. cuadrícula Wuolah)
    min_ch = img_rgb.min(axis=2)
    non_white = min_ch < 247

    # --- Paso 1: Detectar corte superior y laterales con refinamiento en 2 pasadas ---
    # Primero estimamos x_left mirando la banda vertical central-inferior (sin contaminar por el banner top)
    y_band_lo, y_band_hi = int(h * 0.16), int(h * 0.90)
    col_act_left = np.mean(non_white[y_band_lo:y_band_hi, :], axis=0)

    x_left_cut = _longest_activity_cut(col_act_left, start_frac=0.06, max_frac=0.33, gutter_thresh=0.035, min_gutter=6)
    x_left_edge = _find_edge_line_cut(non_white[y_band_lo:y_band_hi, :], axis=0, min_frac=0.06, max_frac=0.33)
    x_left = x_left_edge if x_left_edge is not None else x_left_cut

    x_right_cut = _longest_activity_cut(col_act_left, start_frac=0.06, max_frac=0.33, gutter_thresh=0.035, min_gutter=6, from_end=True)
    x_right_edge = _find_edge_line_cut(non_white[y_band_lo:y_band_hi, :], axis=0, min_frac=0.06, max_frac=0.33, from_end=True)
    x_right = x_right_edge if x_right_edge is not None else x_right_cut

    # Elegimos el lateral real (izquierda es el estándar de Wuolah; soportamos derecha también)
    side = ""
    if x_left is not None and x_right is not None:
        left_strength = float(np.mean(col_act_left[:x_left]))
        right_strength = float(np.mean(col_act_left[x_right:]))
        if left_strength >= right_strength:
            x_right = None
            side = "top+left"
        else:
            x_left = None
            side = "top+right"
    elif x_left is not None:
        side = "top+left"
    elif x_right is not None:
        side = "top+right"

    # Rango horizontal interior (sin incluir la franja lateral detectada)
    inner_x0 = (x_left + 4) if x_left is not None else int(w * 0.08)
    inner_x1 = (x_right - 4) if x_right is not None else int(w * 0.96)
    inner_x0 = max(0, min(inner_x0, w - 10))
    inner_x1 = max(inner_x0 + 10, min(inner_x1, w))

    # Ahora estimamos y_top estrictamente sobre el ancho interior
    row_act_top = np.mean(non_white[:, inner_x0:inner_x1], axis=1)
    y_top_cut = _longest_activity_cut(row_act_top, start_frac=0.05, max_frac=0.28, gutter_thresh=0.035, min_gutter=5)
    y_top_edge = _find_edge_line_cut(non_white[:, inner_x0:inner_x1], axis=1, min_frac=0.05, max_frac=0.28)
    y_top = y_top_edge if y_top_edge is not None else y_top_cut

    # Segunda pasada: refinamos lateral sabiendo ya y_top
    if y_top is not None:
        ref_y0 = min(h - 10, max(y_top + 4, int(h * 0.12)))
        ref_y1 = int(h * 0.93)
        sub_side = non_white[ref_y0:ref_y1, :]
        if side == "top+left":
            x_l2 = _find_edge_line_cut(sub_side, axis=0, min_frac=0.06, max_frac=0.33)
            if x_l2 is not None:
                x_left = x_l2
        elif side == "top+right":
            x_r2 = _find_edge_line_cut(sub_side, axis=0, min_frac=0.06, max_frac=0.33, from_end=True)
            if x_r2 is not None:
                x_right = x_r2

    # Validación: necesitamos estructura clara en L (top + un lateral)
    if y_top is None or (x_left is None and x_right is None):
        # Caso alternativo: banner solo superior muy evidente con texto de publi de Wuolah
        has_margin_ad_text = count_regex_hits(text_lower, PLATFORM_AD_PATTERNS) > 0
        if y_top is not None and has_margin_ad_text and y_top >= int(h * 0.08):
            x0, y0, x1, y1 = 0, y_top, w, detect_bottom_legal_strip(non_white, 0, w)
            reasons.append("franja superior + marcador Wuolah")
            return (x0, y0, x1, y1), 0.72, "top", reasons
        return None, 0.0, "", []

    x0 = x_left if x_left is not None else 0
    x1 = x_right if x_right is not None else w
    y0 = y_top
    y1 = detect_bottom_legal_strip(non_white, x0, x1)

    crop_w = x1 - x0
    crop_h = y1 - y0
    w_frac = crop_w / w
    h_frac = crop_h / h

    # Validación geométrica: el área restante debe seguir siendo una página entera razonable
    if not (0.58 <= w_frac <= 0.945 and 0.58 <= h_frac <= 0.945):
        return None, 0.0, "", []

    # Verificación de preservación de aspecto (Wuolah escala uniformemente)
    orig_ratio = w / h
    crop_ratio = crop_w / crop_h
    ratio_err = abs(crop_ratio - orig_ratio) / orig_ratio
    if ratio_err > 0.16:
        return None, 0.0, "", []

    # Calculamos puntuación de confianza
    score = 0.0
    # 1) Qué tan real y continua es la franja lateral y la superior
    lat_strip = non_white[y0:y1, :x0] if side == "top+left" else non_white[y0:y1, x1:]
    top_strip = non_white[:y0, x0:x1]
    lat_nonwhite = float(np.mean(lat_strip)) if lat_strip.size else 0.0
    top_nonwhite = float(np.mean(top_strip)) if top_strip.size else 0.0

    # Comprobamos además si hay fondo ligeramente tintado (cuadrícula gris) o densidad visual
    lat_edge = float(np.mean(np.mean(lat_strip, axis=1) > 0.02)) if lat_strip.size else 0.0
    top_edge = float(np.mean(np.mean(top_strip, axis=0) > 0.02)) if top_strip.size else 0.0

    if lat_nonwhite >= 0.06 and lat_edge >= 0.60:
        score += 0.35
        reasons.append(f"franja lateral continua ({side})")
    elif lat_nonwhite >= 0.04 and lat_edge >= 0.45:
        score += 0.22

    if top_nonwhite >= 0.06 and top_edge >= 0.60:
        score += 0.35
        reasons.append("franja superior continua")
    elif top_nonwhite >= 0.04 and top_edge >= 0.45:
        score += 0.22

    # 2) El canal blanco justo dentro del recorte confirma que la página original está incrustada
    pad = max(4, int(min(w, h) * 0.008))
    gutter_top = float(np.mean(non_white[y0 : min(y1, y0 + pad), x0:x1]))
    gutter_lat = float(
        np.mean(non_white[y0:y1, x0 : min(x1, x0 + pad)])
        if side == "top+left"
        else np.mean(non_white[y0:y1, max(x0, x1 - pad) : x1])
    )
    if gutter_top < 0.03 and gutter_lat < 0.03:
        score += 0.20
        reasons.append("canal blanco interior limpio")

    # 3) Corroboración por aspecto similar a la página original
    if ratio_err < 0.06:
        score += 0.12
        reasons.append(f"aspecto preservado (err={ratio_err:.2f})")

    # 4) Corroboración por escala tipográfica reducida frente a las páginas limpias
    if baseline_font_size and median_font_size:
        font_ratio = median_font_size / baseline_font_size
        expected = min(w_frac, h_frac)
        if abs(font_ratio - expected) < 0.12:
            score += 0.18
            reasons.append(f"fuente escalada x{font_ratio:.2f} (esperado ~x{expected:.2f})")

    # 5) Marcadores textuales de publi de margen Wuolah (bonus, no obligatorio)
    if count_regex_hits(text_lower, PLATFORM_AD_PATTERNS) > 0:
        score += 0.25
        reasons.append("texto de marco publicitario Wuolah")

    # 6) Que dentro del recorte realmente haya contenido de apuntes (no blanco vacío)
    inner_nonwhite = float(np.mean(non_white[y0:y1, x0:x1]))
    if inner_nonwhite < 0.005:
        return None, 0.0, "", []

    # 7) Penalización si el recorte se parece demasiado a una franja mínima accidental
    if (y0 / h) < 0.065 or ((x0 if side == "top+left" else w - x1) / w) < 0.065:
        score -= 0.15

    # Refinamiento fino: si hay un leve borde/sombra gris de 1-3 px en (x0, y0), entramos 2 px
    # sin tocar el contenido gracias al canal blanco verificado.
    x0_ref = min(x1 - 20, x0 + 2) if side == "top+left" and gutter_lat < 0.04 else x0
    x1_ref = max(x0 + 20, x1 - 2) if side == "top+right" and gutter_lat < 0.04 else x1
    y0_ref = min(y1 - 20, y0 + 2) if gutter_top < 0.04 else y0

    if score >= 0.65:
        return (x0_ref, y0_ref, x1_ref, y1), min(score, 1.0), side, reasons
    return None, score, side, reasons


# ---------------------------------------------------------------------------
# Limpieza de banner horizontal inferior en la portada (pág. 1)
# ---------------------------------------------------------------------------

def detect_cover_bottom_banner(page: fitz.Page, img_rgb: np.ndarray) -> Optional[fitz.Rect]:
    """Detecta el típico banner horizontal de publicidad en la portada de Wuolah."""
    pw, ph = page.rect.width, page.rect.height
    # 1) Búsqueda por imágenes anchas en el tercio inferior
    candidates: List[fitz.Rect] = []
    for info in page.get_image_info(xrefs=True):
        bbox = fitz.Rect(info["bbox"]) & page.rect
        if bbox.is_empty:
            continue
        if (
            bbox.width >= 0.65 * pw
            and 0.07 * ph <= bbox.height <= 0.36 * ph
            and bbox.y0 >= 0.50 * ph
            and bbox.y1 <= 0.96 * ph
        ):
            candidates.append(bbox)

    if candidates:
        # Unimos si el banner está compuesto por varias tiras adyacentes
        u = candidates[0]
        for c in candidates[1:]:
            if abs(c.y0 - u.y1) < 20 or abs(u.y0 - c.y1) < 20 or c.intersects(u):
                u |= c
        # Margen de seguridad mínimo alrededor del banner
        return fitz.Rect(max(0, u.x0 - 2), max(0, u.y0 - 2), min(pw, u.x1 + 2), min(ph, u.y1 + 2))

    # 2) Fallback visual si el banner está vectorizado/aplanado
    h, w, _ = img_rgb.shape
    non_white = img_rgb.min(axis=2) < 245
    y_start = int(h * 0.60)
    y_end = int(h * 0.95)
    row_act = np.mean(non_white[y_start:y_end, int(w * 0.05) : int(w * 0.95)], axis=1)
    # Solo consideramos banda banner si tiene mucha densidad horizontal (> 25%) y está separada por blanco
    dense = np.where(row_act > 0.25)[0]
    if len(dense) >= int(h * 0.08):
        by0 = y_start + int(dense[0])
        by1 = y_start + int(dense[-1])
        # Debe haber un hueco blanco claro arriba de la banda
        above_check = np.mean(non_white[max(0, by0 - 15) : by0, int(w * 0.1) : int(w * 0.9)])
        if above_check < 0.03:
            sx, sy = pw / w, ph / h
            return fitz.Rect(0, max(0, by0 * sy - 3), pw, min(ph, by1 * sy + 3))

    return None


# ---------------------------------------------------------------------------
# Extracción de características y clasificación global inteligente
# ---------------------------------------------------------------------------

def extract_features(doc: fitz.Document, page_index: int) -> PageFeatures:
    page = doc[page_index]
    # Si la página tiene rotación interna, extraemos sobre vista normalizada
    tmp = get_unrotated_temp_doc(doc, page_index) if page.rotation != 0 else None
    p = tmp[0] if tmp else page

    pw, ph = p.rect.width, p.rect.height
    area = max(pw * ph, 1.0)

    text = p.get_text("text") or ""
    text_lower = text.lower()
    fonts, med_font_sz = extract_font_stats(p)

    # Enlaces promocionales
    links = p.get_links()
    promo_links = 0
    for lk in links:
        uri = (lk.get("uri") or "").lower()
        if uri and (
            "wuolah.com" in uri
            or "utm_" in uri
            or "bit.ly" in uri
            or "giveaway" in uri
            or "promo" in uri
            or "offer" in uri
            or "ad" in uri.split("/")[-1]
        ):
            promo_links += 1

    # Área cubierta por imágenes
    max_img_ratio = 0.0
    total_img_ratio = 0.0
    for info in p.get_image_info(xrefs=True):
        bbox = fitz.Rect(info["bbox"]) & p.rect
        if bbox.is_empty:
            continue
        r = (bbox.width * bbox.height) / area
        max_img_ratio = max(max_img_ratio, r)
        total_img_ratio += r

    img_rgb = render_page_rgb(p, target_width=720)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    edges = cv2.Canny(gray, 50, 150)

    sat_mean = float(np.mean(hsv[:, :, 1]))
    nonwhite_ratio = float(np.mean(img_rgb.min(axis=2) < 245))
    edge_density = float(np.mean(edges > 0))
    dhash = compute_dhash(img_rgb)

    if tmp:
        tmp.close()

    return PageFeatures(
        index=page_index,
        width=pw,
        height=ph,
        text=text,
        text_lower=text_lower,
        char_count=len(re.sub(r"\s+", "", text)),
        fonts=fonts,
        median_font_size=med_font_sz,
        has_legal_footer=bool(LEGAL_FOOTER_PATTERN.search(text)),
        has_promo_footer=bool(PROMO_FOOTER_PATTERN.search(text)),
        platform_ad_hits=count_regex_hits(text_lower, PLATFORM_AD_PATTERNS),
        full_ad_strong_hits=count_regex_hits(text_lower, FULL_AD_STRONG_PATTERNS),
        promo_links=promo_links,
        total_links=len(links),
        max_image_area_ratio=max_img_ratio,
        total_image_area_ratio=total_img_ratio,
        dhash=dhash,
        saturation_mean=sat_mean,
        nonwhite_ratio=nonwhite_ratio,
        edge_density=edge_density,
        img_rgb=img_rgb,
    )


def classify_document(features: List[PageFeatures], keep_cover: bool = True) -> Tuple[float, float]:
    """
    Aprende el perfil base de las páginas de apuntes del propio PDF y clasifica
    cada página en: PORTADA, LIMPIA, PARCIAL o COMPLETA.
    Devuelve (target_width, target_height) para normalizar páginas parciales.
    """
    n = len(features)
    if n == 0:
        return 595.28, 841.89

    # Detectamos si la página 0 es la portada estándar de Wuolah
    f0 = features[0]
    is_cover_p0 = (
        count_regex_hits(f0.text_lower, COVER_PATTERNS) >= 1
        or (f0.text_lower.endswith(".pdf") or ".pdf" in f0.text_lower[:200])
        and "wuolah" in f0.text_lower
    )
    if is_cover_p0:
        f0.label = "PORTADA"
        f0.reasons.append("portada Wuolah detectada")

    # Candidatas para aprender el perfil del documento (excluimos portada si existe)
    body = features[1:] if (is_cover_p0 and n > 1) else features

    # Detectamos si el PDF es mayoritariamente texto digital o apuntes escaneados
    char_counts = [f.char_count for f in body]
    median_chars = statistics.median(char_counts) if char_counts else 0
    is_text_based_doc = median_chars >= 80

    # Baseline preliminar de páginas con pinta de apuntes (para evitar contaminar con anuncios completos)
    prelim_clean: List[PageFeatures] = []
    for f in body:
        # Excluimos claramente páginas tipo newsletter/giveaway del baseline
        if f.full_ad_strong_hits >= 1:
            continue
        prelim_clean.append(f)
    if not prelim_clean:
        prelim_clean = body

    # Frecuencia de fuentes y tamaños (para distinguir páginas escaladas y anuncios con otra maquetación)
    font_counter: Counter[str] = Counter()
    for f in prelim_clean:
        for fn in f.fonts:
            font_counter[fn] += 1
    common_fonts = {fn for fn, cnt in font_counter.items() if cnt >= max(2, int(len(prelim_clean) * 0.35))}

    font_sizes = [f.median_font_size for f in prelim_clean if f.median_font_size is not None]
    # El tamaño base suele estar en el percentil alto (las limpias son más grandes que las parciales escaladas)
    baseline_font_size = float(np.percentile(font_sizes, 75)) if font_sizes else None

    # Estadísticas base de pie de página, color, bordes y tamaño
    legal_footer_rate = sum(1 for f in prelim_clean if f.has_legal_footer) / max(len(prelim_clean), 1)
    promo_footer_rate = sum(1 for f in prelim_clean if f.has_promo_footer) / max(len(prelim_clean), 1)
    base_sat = statistics.median([f.saturation_mean for f in prelim_clean])
    base_sat_mad = max(statistics.median([abs(f.saturation_mean - base_sat) for f in prelim_clean]), 3.0)
    base_nonwhite = statistics.median([f.nonwhite_ratio for f in prelim_clean])
    base_nonwhite_mad = max(statistics.median([abs(f.nonwhite_ratio - base_nonwhite) for f in prelim_clean]), 0.04)
    base_edge = statistics.median([f.edge_density for f in prelim_clean])

    # Primera pasada: detección de páginas PARCIALMENTE anunciadas
    for f in body:
        crop, pscore, side, preasons = detect_partial_ad_crop(
            f.img_rgb, f.text_lower, f.median_font_size, baseline_font_size
        )
        f.partial_crop_px = crop
        f.partial_score = pscore
        f.partial_side = side
        if crop is not None:
            f.reasons.extend(preasons)

    # Recalculamos baseline de color/saturación/tamaño/fuente usando páginas que NO son parciales ni full-ad obvias
    clean_pool = [f for f in body if f.partial_crop_px is None and f.full_ad_strong_hits == 0]
    if len(clean_pool) >= 2:
        base_sat = statistics.median([f.saturation_mean for f in clean_pool])
        base_sat_mad = max(statistics.median([abs(f.saturation_mean - base_sat) for f in clean_pool]), 2.5)
        base_nonwhite = statistics.median([f.nonwhite_ratio for f in clean_pool])
        base_nonwhite_mad = max(statistics.median([abs(f.nonwhite_ratio - base_nonwhite) for f in clean_pool]), 0.03)
        base_edge = statistics.median([f.edge_density for f in clean_pool])
        c_font_sizes = [f.median_font_size for f in clean_pool if f.median_font_size is not None]
        if c_font_sizes:
            baseline_font_size = statistics.median(c_font_sizes)
        # Re-evaluamos frecuencias de fuentes sobre clean_pool
        font_counter.clear()
        for f in clean_pool:
            for fn in f.fonts:
                font_counter[fn] += 1
        common_fonts = {fn for fn, cnt in font_counter.items() if cnt >= max(2, int(len(clean_pool) * 0.45))}

    # Conteo de hashes perceptuales casi idénticos (los anuncios completos suelen repetirse)
    dup_counts: Dict[int, int] = {}
    for f in body:
        dup_counts[f.index] = sum(1 for g in body if hamming_distance(f.dhash, g.dhash) <= 5)

    # Segunda pasada: puntuación de página COMPLETAMENTE anunciada
    for f in body:
        ad_score = 0.0
        ad_reasons: List[str] = []

        # 1) Marcadores fuertes de anuncio completo propio de Wuolah (News/Giveaway/Sorteo)
        if f.full_ad_strong_hits >= 2:
            ad_score += 0.90
            ad_reasons.append(f"marcadores fuertes Wuolah ({f.full_ad_strong_hits})")
        elif f.full_ad_strong_hits == 1:
            ad_score += 0.50
            ad_reasons.append("marcador fuerte Wuolah")

        # 2) Ausencia del pie legal/promo estándar cuando la mayoría de apuntes SÍ lo llevan
        if legal_footer_rate >= 0.65 and not f.has_legal_footer:
            ad_score += 0.32
            ad_reasons.append("sin pie legal estándar de apuntes")
        if promo_footer_rate >= 0.45 and not f.has_promo_footer and f.partial_crop_px is None:
            ad_score += 0.16
            ad_reasons.append("sin pie estándar de página limpia")

        # 3) Anomalía tipográfica (las creatividades de anuncios usan otras fuentes)
        if is_text_based_doc and common_fonts and f.fonts and f.partial_crop_px is None:
            overlap = len(f.fonts & common_fonts) / max(len(common_fonts), 1)
            # Solo penalizamos si no comparte casi ninguna fuente dominante
            if overlap == 0.0:
                ad_score += 0.42
                ad_reasons.append("familias tipográficas totalmente distintas")
            elif overlap < 0.25 and len(f.fonts) >= 2:
                ad_score += 0.22
                ad_reasons.append("baja coincidencia tipográfica")

        # 4) Imagen a página completa en un documento que normalmente es de texto digital
        if is_text_based_doc and f.max_image_area_ratio >= 0.72 and f.char_count < max(80, median_chars * 0.20):
            ad_score += 0.70
            ad_reasons.append(f"imagen a página completa ({f.max_image_area_ratio:.0%}) sin apuntes")

        # 5) Enlaces promocionales (los anuncios externos y sorteos suelen incluir URLs)
        if f.promo_links >= 1 and f.partial_crop_px is None:
            ad_score += 0.30
            ad_reasons.append(f"{f.promo_links} enlace(s) promocional(es)")

        # 6) Anomalía visual fuerte (saturación, ocupación o bordes respecto al baseline)
        sat_z = (f.saturation_mean - base_sat) / base_sat_mad
        nw_z = (f.nonwhite_ratio - base_nonwhite) / base_nonwhite_mad
        if sat_z >= 3.0 and f.saturation_mean >= 18.0:
            ad_score += 0.28
            ad_reasons.append(f"saturación anómala ({f.saturation_mean:.1f} vs {base_sat:.1f})")
        if nw_z >= 2.8 and f.nonwhite_ratio >= 0.28 and f.partial_crop_px is None:
            ad_score += 0.22
            ad_reasons.append(f"ocupación visual anómala ({f.nonwhite_ratio:.0%} vs {base_nonwhite:.0%})")
        if f.edge_density > base_edge * 2.1 and f.edge_density > 0.08 and f.partial_crop_px is None:
            ad_score += 0.14
            ad_reasons.append("densidad de bordes muy alta")

        # 7) Página duplicada exacta (en PDFs de apuntes reales no suele repetirse la misma página)
        if dup_counts[f.index] >= 2 and f.partial_crop_px is None:
            # Solo suma fuerte si además hay al menos otro indicio
            if ad_score >= 0.25 or f.saturation_mean > base_sat + 6 or f.max_image_area_ratio > 0.65:
                ad_score += 0.30
                ad_reasons.append(f"página duplicada ({dup_counts[f.index]}x)")

        # 8) Mucho texto promocional sin estructura de apuntes
        if f.platform_ad_hits >= 2 and f.partial_crop_px is None and f.char_count < median_chars * 0.85:
            ad_score += 0.25
            ad_reasons.append("múltiples textos de promoción")

        f.full_ad_score = ad_score

        # Decisión final con prioridad clara: COMPLETA -> PARCIAL -> LIMPIA
        if ad_score >= 0.72 and (f.partial_crop_px is None or f.full_ad_strong_hits >= 1 or ad_score >= 1.05):
            f.label = "COMPLETA"
            f.reasons = ad_reasons
        elif f.partial_crop_px is not None:
            f.label = "PARCIAL"
            # f.reasons ya contiene los motivos geométricos
        else:
            f.label = "LIMPIA"
            f.reasons = []

    # Determinamos el tamaño objetivo (mediana de las páginas limpias; o de todas si no hay limpias)
    size_pool = [f for f in body if f.label == "LIMPIA"] or body
    target_w = statistics.median([f.width for f in size_pool])
    target_h = statistics.median([f.height for f in size_pool])
    return target_w, target_h


# ---------------------------------------------------------------------------
# Reconstrucción limpia del PDF y salida opcional de depuración visual
# ---------------------------------------------------------------------------

def save_debug_image(feat: PageFeatures, debug_dir: Path) -> None:
    """Guarda una imagen anotada para verificar visualmente cada detección."""
    vis = cv2.cvtColor(feat.img_rgb.copy(), cv2.COLOR_RGB2BGR)
    color_map = {
        "LIMPIA": (40, 170, 40),
        "PARCIAL": (0, 140, 255),
        "COMPLETA": (30, 30, 220),
        "PORTADA": (200, 120, 20),
    }
    col = color_map.get(feat.label, (128, 128, 128))
    if feat.label == "PARCIAL" and feat.partial_crop_px is not None:
        x0, y0, x1, y1 = feat.partial_crop_px
        cv2.rectangle(vis, (x0, y0), (x1, y1), (0, 220, 0), 3)
    cv2.putText(
        vis,
        f"P{feat.index + 1}: {feat.label} (p={feat.partial_score:.2f}, a={feat.full_ad_score:.2f})",
        (12, 30),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.75,
        col,
        2,
        cv2.LINE_AA,
    )
    out = debug_dir / f"page_{feat.index + 1:03d}_{feat.label}.png"
    cv2.imwrite(str(out), vis)


def append_clean_partial_page(
    out_doc: fitz.Document,
    src_doc: fitz.Document,
    feat: PageFeatures,
    target_w: float,
    target_h: float,
) -> None:
    """
    Recorta la publicidad de una página PARCIAL, redacta realmente todo lo que queda
    fuera del recorte (texto, imágenes y enlaces) y la reescala de forma vectorial
    al tamaño estándar del documento.
    """
    assert feat.partial_crop_px is not None
    tmp = get_unrotated_temp_doc(src_doc, feat.index)
    tpage = tmp[0]
    pw, ph = tpage.rect.width, tpage.rect.height
    ih, iw, _ = feat.img_rgb.shape
    sx, sy = pw / iw, ph / ih

    px0, py0, px1, py1 = feat.partial_crop_px
    crop_rect = fitz.Rect(
        max(0.0, px0 * sx),
        max(0.0, py0 * sy),
        min(pw, px1 * sx),
        min(ph, py1 * sy),
    )

    # 1) Borrar enlaces que caigan fuera de la zona de apuntes
    for lk in list(tpage.get_links()):
        lrect = fitz.Rect(lk.get("from", fitz.Rect()))
        center = fitz.Point((lrect.x0 + lrect.x1) / 2, (lrect.y0 + lrect.y1) / 2)
        if not crop_rect.contains(center):
            try:
                tpage.delete_link(lk)
            except Exception:
                pass

    # 2) Redacción física de las 4 franjas exteriores (deja 0.5pt de margen para no morder el contenido)
    gap = 0.5
    outer_rects = [
        fitz.Rect(0, 0, pw, max(0.0, crop_rect.y0 - gap)),          # superior
        fitz.Rect(0, min(ph, crop_rect.y1 + gap), pw, ph),          # inferior
        fitz.Rect(0, 0, max(0.0, crop_rect.x0 - gap), ph),          # izquierda
        fitz.Rect(min(pw, crop_rect.x1 + gap), 0, pw, ph),          # derecha
    ]
    added = False
    for r in outer_rects:
        if r.width > 1.0 and r.height > 1.0:
            tpage.add_redact_annot(r, fill=(1, 1, 1))
            added = True
    if added:
        tpage.apply_redactions(
            images=fitz.PDF_REDACT_IMAGE_PIXELS,
            graphics=fitz.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
        )

    # 3) Incrustación vectorial reescalada al tamaño de las páginas limpias
    new_page = out_doc.new_page(width=target_w, height=target_h)
    new_page.show_pdf_page(
        new_page.rect,
        tmp,
        0,
        clip=crop_rect,
        keep_proportion=True,
    )
    tmp.close()


def append_clean_cover_page(
    out_doc: fitz.Document,
    src_doc: fitz.Document,
    feat: PageFeatures,
    clean_cover: bool = True,
) -> None:
    if not clean_cover:
        out_doc.insert_pdf(src_doc, from_page=feat.index, to_page=feat.index)
        return

    tmp = get_unrotated_temp_doc(src_doc, feat.index)
    tpage = tmp[0]
    banner = detect_cover_bottom_banner(tpage, feat.img_rgb)
    if banner is not None:
        feat.reasons.append("banner inferior de portada eliminado")
        for lk in list(tpage.get_links()):
            lrect = fitz.Rect(lk.get("from", fitz.Rect()))
            if lrect.intersects(banner):
                try:
                    tpage.delete_link(lk)
                except Exception:
                    pass
        tpage.add_redact_annot(banner, fill=(1, 1, 1))
        tpage.apply_redactions(
            images=fitz.PDF_REDACT_IMAGE_PIXELS,
            graphics=fitz.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
        )
        out_doc.insert_pdf(tmp, from_page=0, to_page=0)
    else:
        out_doc.insert_pdf(src_doc, from_page=feat.index, to_page=feat.index)
    tmp.close()


def process_pdf(
    input_path: Path,
    output_path: Path,
    clean_cover: bool = True,
    dry_run: bool = False,
    debug_dir: Optional[Path] = None,
) -> None:
    src_doc = fitz.open(input_path)
    total = len(src_doc)
    print(f"\n=== Analizando: {input_path.name} ({total} páginas) ===")

    features = [extract_features(src_doc, i) for i in range(total)]
    target_w, target_h = classify_document(features, keep_cover=not clean_cover)

    counts = Counter(f.label for f in features)
    for f in features:
        extra = f" | {', '.join(f.reasons)}" if f.reasons else ""
        crop_info = ""
        if f.label == "PARCIAL" and f.partial_crop_px is not None:
            crop_info = f" [{f.partial_side} -> crop {f.partial_crop_px}]"
        print(
            f"  Pág. {f.index + 1:02d}: {f.label:<8} "
            f"(parcial={f.partial_score:.2f}, ad={f.full_ad_score:.2f}){crop_info}{extra}"
        )

    if debug_dir is not None:
        debug_dir.mkdir(parents=True, exist_ok=True)
        for f in features:
            save_debug_image(f, debug_dir)
        print(f"  [debug] Imágenes de diagnóstico guardadas en: {debug_dir}")

    print(
        f"Resumen -> PORTADA: {counts['PORTADA']} | LIMPIAS: {counts['LIMPIA']} | "
        f"PARCIALES restauradas: {counts['PARCIAL']} | COMPLETAS eliminadas: {counts['COMPLETA']}"
    )

    if dry_run:
        src_doc.close()
        return

    out_doc = fitz.open()
    for f in features:
        if f.label == "COMPLETA":
            continue
        elif f.label == "PORTADA":
            append_clean_cover_page(out_doc, src_doc, f, clean_cover=clean_cover)
        elif f.label == "PARCIAL":
            append_clean_partial_page(out_doc, src_doc, f, target_w, target_h)
        else:  # LIMPIA -> intacta
            out_doc.insert_pdf(src_doc, from_page=f.index, to_page=f.index)

    # Preservamos metadatos básicos y optimizamos eliminando objetos huérfanos
    out_doc.set_metadata(src_doc.metadata or {})
    output_path.parent.mkdir(parents=True, exist_ok=True)
    out_doc.save(
        str(output_path),
        garbage=4,
        deflate=True,
        clean=True,
    )
    out_pages = len(out_doc)
    out_doc.close()
    src_doc.close()

    in_mb = input_path.stat().st_size / (1024 * 1024)
    out_mb = output_path.stat().st_size / (1024 * 1024)
    print(f"Guardado: {output_path} ({out_pages} págs | {in_mb:.2f} MB -> {out_mb:.2f} MB)")


def main() -> None:
    if len(sys.argv) == 1:
        print("Error: faltan argumentos. Debes indicar un archivo PDF o una carpeta.")
        print("Uso básico: limpiar-wuolah <archivo.pdf | carpeta> [opciones]")
        print("Usa 'limpiar-wuolah -help' (o --help / -h) para ver todas las opciones y ejemplos.")
        sys.exit(1)

    epilog = """
Ejemplos de uso:
  limpiar-wuolah ~/Descargas/apuntes.pdf
      Genera '~/Descargas/apuntes_limpio.pdf' automáticamente.

  limpiar-wuolah ~/Descargas/apuntes.pdf -o ~/Descargas/final.pdf
      Guarda el resultado con el nombre y ruta que elijas.

  limpiar-wuolah ~/Descargas/carpeta_pdfs -o ~/Descargas/limpios
      Limpia todos los PDFs de una carpeta de golpe.

  limpiar-wuolah ~/Descargas/apuntes.pdf --dry-run
      Solo analiza y muestra qué haría en cada página, sin crear el PDF.

  limpiar-wuolah ~/Descargas/apuntes.pdf --dry-run --debug-dir ~/Descargas/debug
      Igual que arriba, pero guarda imágenes PNG con los recortes marcados.

  limpiar-wuolah ~/Descargas/apuntes.pdf --keep-cover
      No elimina el banner inferior de la portada (página 1).
"""

    parser = argparse.ArgumentParser(
        prog="limpiar-wuolah",
        add_help=False,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        description=(
            "Limpia automáticamente la publicidad de PDFs de Wuolah.\n"
            "  - Elimina páginas completamente publicitarias.\n"
            "  - Recorta anuncios en márgenes y reescala vectorialmente la página.\n"
            "  - Deja intactas las páginas limpias."
        ),
        epilog=epilog,
    )

    parser.add_argument(
        "input",
        type=Path,
        help="Ruta a un archivo PDF concreto o a una carpeta con varios PDFs.",
    )
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help=(
            "Archivo PDF o carpeta de salida. Si no se indica, crea "
            "'<nombre>_limpio.pdf' (o la subcarpeta 'limpios/')."
        ),
    )
    parser.add_argument(
        "--keep-cover",
        action="store_true",
        help="Conserva la portada (página 1) tal cual, sin quitarle el banner inferior.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Modo simulación: muestra el diagnóstico por página sin generar PDF de salida.",
    )
    parser.add_argument(
        "--debug-dir",
        type=Path,
        default=None,
        help="Carpeta donde guardar imágenes PNG anotadas para verificar detecciones y recortes.",
    )
    parser.add_argument(
        "-h",
        "-help",
        "--help",
        action="help",
        help="Muestra este mensaje de ayuda con todas las opciones y sale.",
    )

    args = parser.parse_args()

    if not args.input.exists():
        print(f"Error: no existe '{args.input}'", file=sys.stderr)
        sys.exit(1)

    if args.input.is_file():
        out = args.output or args.input.with_name(f"{args.input.stem}_limpio.pdf")
        process_pdf(
            args.input,
            out,
            clean_cover=not args.keep_cover,
            dry_run=args.dry_run,
            debug_dir=args.debug_dir,
        )
    else:
        pdfs = sorted(args.input.glob("*.pdf"))
        if not pdfs:
            print(f"No se encontraron PDFs en '{args.input}'.")
            return
        out_dir = args.output or (args.input / "limpios")
        for pdf in pdfs:
            if pdf.stem.endswith("_limpio"):
                continue
            dbg = (args.debug_dir / pdf.stem) if args.debug_dir else None
            process_pdf(
                pdf,
                out_dir / pdf.name,
                clean_cover=not args.keep_cover,
                dry_run=args.dry_run,
                debug_dir=dbg,
            )


if __name__ == "__main__":
    main()
