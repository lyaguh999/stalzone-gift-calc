from __future__ import annotations

import base64
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from rapidocr_onnxruntime import RapidOCR

WEIGHT_PER_GIFT_GRAMS = 200

CATEGORY_LABELS_RU = {
    "huge": "Огромный",
    "large": "Большой",
    "other": "Остальные",
}

SUBTYPE_LABELS_RU = {
    "huge": "Огромный",
    "large": "Большой",
    "medium": "Средний",
    "small": "Маленький",
    "normal": "Обычный",
    "other": "Остальные",
}

FOLDER_TO_CATEGORY: Dict[str, Tuple[str, str]] = {
    "huge": ("huge", "huge"),
    "огромный": ("huge", "huge"),
    "огромные": ("huge", "huge"),
    "ogromny": ("huge", "huge"),
    "large": ("large", "large"),
    "большой": ("large", "large"),
    "большие": ("large", "large"),
    "bolshoy": ("large", "large"),
    "medium": ("other", "medium"),
    "средний": ("other", "medium"),
    "средние": ("other", "medium"),
    "sredniy": ("other", "medium"),
    "small": ("other", "small"),
    "маленький": ("other", "small"),
    "маленькие": ("other", "small"),
    "malenkiy": ("other", "small"),
    "normal": ("other", "normal"),
    "обычный": ("other", "normal"),
    "обычные": ("other", "normal"),
    "obychniy": ("other", "normal"),
    "other": ("other", "other"),
    "остальные": ("other", "other"),
}

SUPPORTED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}


@dataclass
class GiftTemplate:
    path: Path
    category: str  # "huge" | "large" | "other"
    subtype: str   # "huge" | "large" | "medium" | "small" | "normal" | "other"
    hsv_hist: np.ndarray
    patch_64: np.ndarray


@dataclass
class OCRCandidate:
    count: int
    has_x_marker: bool
    confidence: float
    raw_text: str
    pass_name: str


@dataclass
class SlotAnalysis:
    slot_index: int
    bbox: Tuple[int, int, int, int]  # x, y, w, h
    category: str  # "huge" | "large" | "other"
    category_ru: str
    subtype: str
    count: int
    weight_grams: int
    ocr_confidence: float
    classification_confidence: float
    needs_review: bool
    review_reasons: List[str] = field(default_factory=list)
    raw_ocr_texts: List[str] = field(default_factory=list)
    detected_weight_grams: Optional[int] = None
    thumbnail_b64: str = ""


class TemplateStore:
    """Loads and caches reference gift images from assets/gifts/."""

    def __init__(self, assets_dir: Path) -> None:
        self.assets_dir = assets_dir
        self.templates: List[GiftTemplate] = []
        self._last_signature: Optional[Tuple[Tuple[str, float], ...]] = None
        self.reload_if_needed()

    def _infer_category(self, file_path: Path) -> Optional[Tuple[str, str]]:
        rel_parts = [p.lower() for p in file_path.relative_to(self.assets_dir).parts]
        for part in rel_parts[:-1]:
            if part in FOLDER_TO_CATEGORY:
                return FOLDER_TO_CATEGORY[part]
        stem = file_path.stem.lower()
        for key, val in FOLDER_TO_CATEGORY.items():
            if key in stem:
                return val
        return None

    def _compute_signature(self) -> Tuple[Tuple[str, float], ...]:
        if not self.assets_dir.exists():
            return ()
        items: List[Tuple[str, float]] = []
        for p in sorted(self.assets_dir.rglob("*")):
            if p.is_file() and p.suffix.lower() in SUPPORTED_IMAGE_EXTS:
                try:
                    items.append((str(p), p.stat().st_mtime))
                except OSError:
                    continue
        return tuple(items)

    def reload_if_needed(self) -> None:
        sig = self._compute_signature()
        if sig == self._last_signature:
            return
        self._last_signature = sig
        self.templates = []
        for path_str, _ in sig:
            p = Path(path_str)
            cat_info = self._infer_category(p)
            if not cat_info:
                continue
            img = _imread_unicode(p)
            if img is None or img.size == 0:
                continue
            roi = _extract_icon_body(img)
            hist = _compute_hsv_hist(roi)
            patch = cv2.resize(roi, (64, 64), interpolation=cv2.INTER_AREA)
            self.templates.append(
                GiftTemplate(
                    path=p,
                    category=cat_info[0],
                    subtype=cat_info[1],
                    hsv_hist=hist,
                    patch_64=patch,
                )
            )

    def summary(self) -> Dict[str, int]:
        self.reload_if_needed()
        counts = {"huge": 0, "large": 0, "other": 0, "total": len(self.templates)}
        for t in self.templates:
            counts[t.category] = counts.get(t.category, 0) + 1
        return counts


def _imread_unicode(path: Path) -> Optional[np.ndarray]:
    try:
        data = np.fromfile(str(path), dtype=np.uint8)
        if data.size == 0:
            return None
        return cv2.imdecode(data, cv2.IMREAD_COLOR)
    except Exception:
        return None


def _extract_icon_body(slot_img: np.ndarray) -> np.ndarray:
    """Extracts the center gift area and masks out top-right Nx badge and bottom-left weight."""
    h, w = slot_img.shape[:2]
    y1, y2 = int(h * 0.14), max(int(h * 0.88), int(h * 0.14) + 1)
    x1, x2 = int(w * 0.10), max(int(w * 0.90), int(w * 0.10) + 1)
    body = slot_img[y1:y2, x1:x2].copy()
    bh, bw = body.shape[:2]
    # Mask top-right corner of the body where Nx text may overlap
    mask_y = int(bh * 0.28)
    mask_x = int(bw * 0.55)
    if mask_y > 0 and mask_x < bw:
        body[:mask_y, mask_x:] = 0
    return body


def _compute_hsv_hist(bgr_img: np.ndarray) -> np.ndarray:
    hsv = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2HSV)
    mask = cv2.inRange(hsv, np.array([0, 0, 40]), np.array([180, 255, 255]))
    if cv2.countNonZero(mask) < 15:
        mask = None
    hist = cv2.calcHist([hsv], [0, 1], mask, [24, 16], [0, 180, 0, 256])
    cv2.normalize(hist, hist, alpha=0, beta=1, norm_type=cv2.NORM_MINMAX)
    return hist


def _parse_count_token(raw_text: str) -> Optional[Tuple[int, bool]]:
    """
    Parses slot count text like '167x', '50x', '50 х', '50×'.
    CRITICAL: 'x' is a multiplier marker, NEVER a digit ('50x' -> 50, never 500).
    """
    if not raw_text:
        return None
    cleaned = raw_text.strip()
    cleaned = cleaned.replace("Х", "x").replace("х", "x").replace("X", "x").replace("×", "x").replace("*", "x")
    cleaned = re.sub(r"\s+", "", cleaned)

    m = re.fullmatch(r"(\d{1,5})x", cleaned)
    if m:
        val = int(m.group(1))
        if val >= 1:
            return val, True

    m_embed = re.search(r"(?<!\d)(\d{1,5})x\b", cleaned)
    if m_embed:
        val = int(m_embed.group(1))
        if val >= 1:
            return val, True

    m_digits = re.fullmatch(r"(\d{1,5})", cleaned)
    if m_digits:
        val = int(m_digits.group(1))
        if val >= 1:
            return val, False

    return None


def _parse_weight_grams(raw_text: str) -> Optional[int]:
    """
    Parses weight text such as '800 г', '5,2kr', '11,4 кг' into grams.
    When decimal comma/dot is present in kg (e.g. '11,4'), the integer part is kg (11000 g)
    and the fractional digit is hundreds of grams (4 -> 400 g => 11400 g).
    """
    if not raw_text:
        return None
    text = raw_text.lower().replace(",", ".")
    m = re.search(r"(\d+)(?:\.(\d+))?\s*(кг|kg|kr|kг|k0|к0|г|g|к|k)(?:\b|$)", text)
    if not m:
        return None
    int_part = int(m.group(1))
    frac_str = m.group(2)
    unit = m.group(3)
    if unit in ("кг", "kg", "kr", "kг", "k0", "к0", "к", "k"):
        grams = int_part * 1000
        if frac_str:
            # '11,4' -> 4 * 100 = 400g; '11,40' -> 400g
            frac_val = float(f"0.{frac_str}")
            grams += int(round(frac_val * 1000))
    else:
        grams = int_part
        if frac_str:
            grams = int(round(float(f"{int_part}.{frac_str}")))
    return grams if grams >= 100 else None


class GiftScreenshotAnalyzer:
    """Local CV + multi-pass OCR analyzer for Stalzone inventory screenshots."""

    def __init__(self, assets_dir: Path) -> None:
        self.template_store = TemplateStore(assets_dir)
        self.ocr = RapidOCR()

    def _run_ocr_items(self, img_bgr: np.ndarray) -> List[Tuple[List[List[float]], str, float]]:
        result, _ = self.ocr(img_bgr)
        if not result:
            return []
        out: List[Tuple[List[List[float]], str, float]] = []
        for item in result:
            if len(item) >= 3:
                box = item[0]
                text = str(item[1]).strip()
                try:
                    score = float(item[2])
                except (TypeError, ValueError):
                    score = 0.5
                if text:
                    out.append((box, text, score))
        return out

    def _run_ocr_texts(self, img_bgr: np.ndarray) -> List[Tuple[str, float]]:
        return [(text, score) for _, text, score in self._run_ocr_items(img_bgr)]

    def _build_count_passes(self, roi_bgr: np.ndarray) -> List[Tuple[str, np.ndarray]]:
        """Multi-pass preprocessing on upscaled top-right corner crop."""
        h, w = roi_bgr.shape[:2]
        scale = 3.5 if max(h, w) < 160 else 2.5
        up = cv2.resize(roi_bgr, (0, 0), fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
        up_pad = cv2.copyMakeBorder(up, 14, 14, 14, 14, cv2.BORDER_REPLICATE)

        gray = cv2.cvtColor(up_pad, cv2.COLOR_BGR2GRAY)
        clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8)).apply(gray)
        clahe_bgr = cv2.cvtColor(clahe, cv2.COLOR_GRAY2BGR)

        hsv = cv2.cvtColor(up_pad, cv2.COLOR_BGR2HSV)
        bright_mask = cv2.inRange(hsv, np.array([0, 0, 155]), np.array([180, 110, 255]))
        kernel = np.ones((2, 2), np.uint8)
        bright_mask = cv2.morphologyEx(bright_mask, cv2.MORPH_CLOSE, kernel)
        bright_inv = cv2.bitwise_not(bright_mask)
        bright_inv_bgr = cv2.cvtColor(bright_inv, cv2.COLOR_GRAY2BGR)

        blur = cv2.GaussianBlur(gray, (3, 3), 0)
        _, otsu = cv2.threshold(blur, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        otsu_inv = cv2.bitwise_not(otsu)
        otsu_inv_bgr = cv2.cvtColor(otsu_inv, cv2.COLOR_GRAY2BGR)

        adapt = cv2.adaptiveThreshold(
            clahe, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 21, -6
        )
        adapt_inv = cv2.bitwise_not(adapt)
        adapt_inv_bgr = cv2.cvtColor(adapt_inv, cv2.COLOR_GRAY2BGR)

        return [
            ("upscaled", up_pad),
            ("clahe", clahe_bgr),
            ("bright_inv", bright_inv_bgr),
            ("otsu_inv", otsu_inv_bgr),
            ("adapt_inv", adapt_inv_bgr),
        ]

    def _read_slot_count(self, slot_bgr: np.ndarray) -> Tuple[Optional[int], float, List[str], Optional[int], bool]:
        """
        Returns (count, confidence, raw_texts, detected_weight_grams, uncertain).
        """
        h, w = slot_bgr.shape[:2]
        roi_primary = slot_bgr[0:max(1, int(h * 0.35)), int(w * 0.32):w]
        roi_wide = slot_bgr[0:max(1, int(h * 0.42)), int(w * 0.16):w]

        candidates: List[OCRCandidate] = []
        raw_texts: List[str] = []
        saw_percent = False

        for roi_name, roi in (("primary", roi_primary), ("wide", roi_wide)):
            if roi.size == 0:
                continue
            for pass_name, proc_img in self._build_count_passes(roi):
                for text, score in self._run_ocr_texts(proc_img):
                    raw_texts.append(f"{roi_name}/{pass_name}:{text}({score:.2f})")
                    if "%" in text:
                        saw_percent = True
                        continue
                    parsed = _parse_count_token(text)
                    if parsed is not None:
                        val, has_x = parsed
                        candidates.append(
                            OCRCandidate(
                                count=val,
                                has_x_marker=has_x,
                                confidence=score,
                                raw_text=text,
                                pass_name=f"{roi_name}/{pass_name}",
                            )
                        )
            x_counts = [c.count for c in candidates if c.has_x_marker]
            if len(x_counts) >= 2 and len(set(x_counts)) == 1:
                break

        # Bottom-left weight ROI (e.g. '5,2 кг', '12,6 кг', '11,2 кг')
        detected_weight: Optional[int] = None
        bottom_roi = slot_bgr[int(h * 0.62):h, 0:max(1, int(w * 0.85))]
        if bottom_roi.size > 0:
            up_bottom = cv2.resize(bottom_roi, (0, 0), fx=2.8, fy=2.8, interpolation=cv2.INTER_CUBIC)
            up_bottom = cv2.copyMakeBorder(up_bottom, 10, 10, 10, 10, cv2.BORDER_REPLICATE)
            for _, proc_b in self._build_count_passes(bottom_roi)[:3]:
                for text, _ in self._run_ocr_texts(proc_b):
                    w_g = _parse_weight_grams(text)
                    if w_g is not None:
                        detected_weight = w_g
                        break
                if detected_weight is not None:
                    break

        if not candidates:
            return None, 0.0, raw_texts[:8], detected_weight, True

        score_by_val: Dict[int, float] = {}
        max_conf_by_val: Dict[int, float] = {}
        for c in candidates:
            weight = (1.6 if c.has_x_marker else 0.7) * max(c.confidence, 0.2)
            score_by_val[c.count] = score_by_val.get(c.count, 0.0) + weight
            max_conf_by_val[c.count] = max(max_conf_by_val.get(c.count, 0.0), c.confidence)

        best_val = max(score_by_val, key=lambda k: score_by_val[k])
        total_score = sum(score_by_val.values())
        agreement = score_by_val[best_val] / total_score if total_score > 0 else 0.0
        best_conf = max_conf_by_val[best_val]
        uncertain = agreement < 0.55 or best_conf < 0.65

        return best_val, round(min(best_conf, 0.99), 3), raw_texts[:10], detected_weight, uncertain

    def _detect_title_category(self, slot_bgr: np.ndarray) -> Optional[Tuple[str, str]]:
        """Reads optional item title in top half of 2x2 / 2x1 slots (Cyrillic or Latin OCR lookalikes)."""
        h, w = slot_bgr.shape[:2]
        if min(h, w) < 95:
            return None
        title_roi = slot_bgr[0:int(h * 0.45), 0:int(w * 0.88)]
        if title_roi.size == 0:
            return None
        up = cv2.resize(title_roi, (0, 0), fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        for text, _ in self._run_ocr_texts(up):
            t = text.lower()
            if "огромн" in t or "orpomb" in t or "orpomh" in t:
                return "huge", "huge"
            if "больш" in t or "bonbw" in t or "bolsh" in t:
                return "large", "large"
            if "средн" in t or "cpeд" in t or "cped" in t:
                return "other", "medium"
            if "маленьк" in t or "maneh" in t or "malen" in t:
                return "other", "small"
            if "обычн" in t or "o6bi" in t or "obyc" in t:
                return "other", "normal"
        return None

    def _classify_slot_gift(self, slot_bgr: np.ndarray) -> Tuple[str, str, float, bool]:
        """
        Classifies slot into ('huge' | 'large' | 'other', subtype, confidence, uncertain).
        Combines title OCR (when present), reference templates in assets/gifts/, and HSV color analysis.
        """
        title_match = self._detect_title_category(slot_bgr)
        if title_match is not None:
            return title_match[0], title_match[1], 0.98, False

        self.template_store.reload_if_needed()
        body = _extract_icon_body(slot_bgr)
        if body.size == 0:
            return "other", "other", 0.3, True

        hsv = cv2.cvtColor(body, cv2.COLOR_BGR2HSV)
        fg_mask = hsv[:, :, 2] >= 65
        fg_pixels = int(np.count_nonzero(fg_mask))
        if fg_pixels < 12:
            return "other", "other", 0.3, True

        h_vals = hsv[:, :, 0][fg_mask]
        s_vals = hsv[:, :, 1][fg_mask]
        v_vals = hsv[:, :, 2][fg_mask]

        red_mask = ((h_vals <= 12) | (h_vals >= 165)) & (s_vals >= 75) & (v_vals >= 70)
        white_mask = (s_vals <= 52) & (v_vals >= 85)
        other_color_mask = ~(red_mask | white_mask)

        red_ratio = float(np.count_nonzero(red_mask)) / fg_pixels
        white_ratio = float(np.count_nonzero(white_mask)) / fg_pixels
        other_ratio = float(np.count_nonzero(other_color_mask)) / fg_pixels

        color_scores = {
            "huge": min(1.0, red_ratio * 2.2),
            "large": min(1.0, white_ratio * 2.0),
            "other": min(1.0, other_ratio * 1.4),
        }

        templates = self.template_store.templates
        if templates:
            slot_hist = _compute_hsv_hist(body)
            slot_patch = cv2.resize(body, (64, 64), interpolation=cv2.INTER_AREA)

            tmpl_scores: Dict[str, float] = {"huge": 0.0, "large": 0.0, "other": 0.0}
            best_subtype_by_cat: Dict[str, str] = {"huge": "huge", "large": "large", "other": "other"}

            for t in templates:
                hist_sim = float(cv2.compareHist(slot_hist, t.hsv_hist, cv2.HISTCMP_CORREL))
                hist_sim = max(0.0, min(1.0, (hist_sim + 1.0) / 2.0))
                res = cv2.matchTemplate(slot_patch, t.patch_64, cv2.TM_CCOEFF_NORMED)
                struct_sim = float(np.max(res))
                struct_sim = max(0.0, min(1.0, (struct_sim + 1.0) / 2.0))
                combined_t = 0.6 * hist_sim + 0.4 * struct_sim
                if combined_t > tmpl_scores[t.category]:
                    tmpl_scores[t.category] = combined_t
                    best_subtype_by_cat[t.category] = t.subtype

            final_scores = {
                cat: 0.65 * tmpl_scores[cat] + 0.35 * color_scores[cat]
                for cat in ("huge", "large", "other")
            }
            sorted_cats = sorted(final_scores.items(), key=lambda kv: kv[1], reverse=True)
            best_cat, best_score = sorted_cats[0]
            second_score = sorted_cats[1][1]
            margin = best_score - second_score
            uncertain = margin < 0.08 or best_score < 0.42
            return best_cat, best_subtype_by_cat[best_cat], round(best_score, 3), uncertain

        sorted_cats = sorted(color_scores.items(), key=lambda kv: kv[1], reverse=True)
        best_cat, best_score = sorted_cats[0]
        second_score = sorted_cats[1][1]
        margin = best_score - second_score
        uncertain = margin < 0.12 or best_score < 0.35
        return best_cat, best_cat, round(best_score, 3), uncertain

    def _find_anchors(self, img_bgr: np.ndarray) -> Tuple[List[Tuple[int, int, int, int, int, int]], List[Tuple[int, int, int, int, int]]]:
        """
        Runs OCR on the upscaled full image to find:
        - nx_anchors: (x1, y1, x2, y2, count, has_x) for every 'Nx' token
        - weight_anchors: (x1, y1, x2, y2, grams) for every weight token
        """
        H, W = img_bgr.shape[:2]
        scale = 2.0 if max(H, W) < 1000 else 1.4
        up = cv2.resize(img_bgr, (0, 0), fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
        nx_anchors: List[Tuple[int, int, int, int, int, int]] = []
        weight_anchors: List[Tuple[int, int, int, int, int]] = []

        for box, text, _ in self._run_ocr_items(up):
            xs = [pt[0] / scale for pt in box]
            ys = [pt[1] / scale for pt in box]
            bx1, by1 = int(round(min(xs))), int(round(min(ys)))
            bx2, by2 = int(round(max(xs))), int(round(max(ys)))

            parsed = _parse_count_token(text)
            if parsed is not None and parsed[1]:
                nx_anchors.append((bx1, by1, bx2, by2, parsed[0], 1))
                continue

            w_g = _parse_weight_grams(text)
            if w_g is not None:
                weight_anchors.append((bx1, by1, bx2, by2, w_g))

        return nx_anchors, weight_anchors

    def _detect_slots(
        self,
        img_bgr: np.ndarray,
        nx_anchors: List[Tuple[int, int, int, int, int, int]],
        weight_anchors: List[Tuple[int, int, int, int, int]],
    ) -> List[Tuple[int, int, int, int]]:
        """
        Detects variable-size inventory slots (1x1, 2x1, 2x2) regardless of resolution or scale.
        Combines contour detection with Nx + weight anchor pairing so no slot is missed even if borders are faint.
        """
        H, W = img_bgr.shape[:2]
        gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)

        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
        edges = cv2.Canny(clahe, 22, 75)
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
        closed = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel, iterations=2)

        contours, _ = cv2.findContours(closed, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)

        min_dim = max(32, int(min(H, W) * 0.045))
        candidates: List[Tuple[int, int, int, int]] = []
        for cnt in contours:
            x, y, w, h = cv2.boundingRect(cnt)
            if w < min_dim or h < min_dim:
                continue
            if w > W * 0.90 and h > H * 0.90:
                continue
            aspect = w / float(h)
            if not (0.55 <= aspect <= 2.65):
                continue
            peri = cv2.arcLength(cnt, True)
            approx = cv2.approxPolyDP(cnt, 0.03 * peri, True)
            area_ratio = cv2.contourArea(cnt) / float(w * h)
            if len(approx) > 10 and area_ratio < 0.72:
                continue
            candidates.append((x, y, w, h))

        deduped = _nms_boxes(candidates, iou_threshold=0.72)

        non_containers: List[Tuple[int, int, int, int]] = []
        for box in deduped:
            children = [c for c in deduped if c != box and _is_inside(c, box, margin=4)]
            if len(children) >= 2:
                continue
            non_containers.append(box)

        # Estimate base 1x1 cell size from smaller detected boxes or image dimensions
        small_cells = [b for b in non_containers if 0.7 <= (b[2] / float(b[3])) <= 1.3]
        est_cell = int(np.median([min(b[2], b[3]) for b in small_cells])) if small_cells else max(56, min(H, W) // 5)

        if nx_anchors:
            matched: List[Tuple[int, int, int, int]] = []
            used_weights = set()

            for bx1, by1, bx2, by2, _, _ in nx_anchors:
                cx, cy = (bx1 + bx2) // 2, (by1 + by2) // 2
                enclosing = [
                    b for b in non_containers
                    if b[0] <= cx <= b[0] + b[2]
                    and b[1] <= cy <= b[1] + b[3]
                    and cx >= b[0] + b[2] * 0.35
                    and cy <= b[1] + b[3] * 0.45
                ]
                if enclosing:
                    best_box = min(enclosing, key=lambda b: b[2] * b[3])
                    if best_box not in matched:
                        matched.append(best_box)
                    continue

                # Anchor-based slot reconstruction: pair Nx (top-right) with nearest weight (bottom-left)
                best_w_idx = None
                best_dist = float("inf")
                for wi, (wx1, wy1, wx2, wy2, _) in enumerate(weight_anchors):
                    if wi in used_weights:
                        continue
                    # Weight is below and to the left of Nx
                    if wx1 < bx2 and wy2 > by1:
                        dx = bx2 - wx1
                        dy = wy2 - by1
                        if 25 <= dx <= est_cell * 3.2 and 25 <= dy <= est_cell * 3.2:
                            dist = dx + dy
                            if dist < best_dist:
                                best_dist = dist
                                best_w_idx = wi

                if best_w_idx is not None:
                    used_weights.add(best_w_idx)
                    wx1, wy1, wx2, wy2, _ = weight_anchors[best_w_idx]
                    pad_x = max(6, int((bx2 - wx1) * 0.05))
                    pad_y = max(6, int((wy2 - by1) * 0.06))
                    sx1 = max(0, wx1 - pad_x)
                    sy1 = max(0, by1 - pad_y)
                    sx2 = min(W, bx2 + pad_x)
                    sy2 = min(H, wy2 + pad_y)
                    matched.append((sx1, sy1, sx2 - sx1, sy2 - sy1))
                else:
                    # Single cell fallback around Nx
                    sx2 = min(W, bx2 + 8)
                    sy1 = max(0, by1 - 8)
                    sx1 = max(0, sx2 - est_cell)
                    sy2 = min(H, sy1 + est_cell)
                    matched.append((sx1, sy1, sx2 - sx1, sy2 - sy1))

            if matched:
                return _sort_reading_order(_nms_boxes(matched, iou_threshold=0.65))

        top_level = [
            b for b in non_containers
            if not any(b != other and _is_inside(b, other, margin=2) for other in non_containers)
        ]
        if len(top_level) >= 2:
            return _sort_reading_order(top_level)

        return [(0, 0, W, H)]

    def _is_empty_slot(self, slot_bgr: np.ndarray) -> bool:
        h, w = slot_bgr.shape[:2]
        center = slot_bgr[int(h * 0.2):int(h * 0.8), int(w * 0.2):int(w * 0.8)]
        if center.size == 0:
            return True
        return float(np.std(center)) < 9.0

    def analyze_image(self, image_bytes: bytes) -> Dict:
        arr = np.frombuffer(image_bytes, dtype=np.uint8)
        img_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img_bgr is None or img_bgr.size == 0:
            raise ValueError("Не удалось декодировать изображение. Поддерживаются PNG, JPG, WEBP, BMP.")

        nx_anchors, weight_anchors = self._find_anchors(img_bgr)
        boxes = self._detect_slots(img_bgr, nx_anchors, weight_anchors)
        multi_slot_mode = len(boxes) > 1

        slots_out: List[SlotAnalysis] = []
        totals = {"huge": 0, "large": 0, "other": 0}

        for x, y, w, h in boxes:
            slot_bgr = img_bgr[y:y + h, x:x + w]
            if multi_slot_mode and self._is_empty_slot(slot_bgr):
                continue

            ocr_count, ocr_conf, raw_texts, detected_weight, ocr_uncertain = self._read_slot_count(slot_bgr)
            if any("%" in t for t in raw_texts) and ocr_count is None:
                continue
            cat, subtype, cls_conf, cls_uncertain = self._classify_slot_gift(slot_bgr)

            review_reasons: List[str] = []
            final_count = ocr_count

            # Prefer full-image weight anchor inside bottom-left of this slot if available
            if weight_anchors:
                inside_weights = [
                    wg for wx1, wy1, wx2, wy2, wg in weight_anchors
                    if x - 6 <= (wx1 + wx2) / 2 <= x + w * 0.80
                    and y + h * 0.55 <= (wy1 + wy2) / 2 <= y + h + 6
                ]
                if inside_weights:
                    detected_weight = max(inside_weights)

            # Fallback to full-image Nx anchor inside this slot if corner multi-pass missed it
            if final_count is None and nx_anchors:
                inside_anchors = [
                    cnt for bx1, by1, bx2, by2, cnt, _ in nx_anchors
                    if x + w * 0.28 <= (bx1 + bx2) / 2 <= x + w and y <= (by1 + by2) / 2 <= y + h * 0.45
                ]
                if inside_anchors:
                    final_count = inside_anchors[0]
                    ocr_conf = max(ocr_conf, 0.78)
                    ocr_uncertain = False

            # Weight cross-check (1 gift = 200 g)
            if detected_weight is not None:
                weight_expected = max(1, round(detected_weight / WEIGHT_PER_GIFT_GRAMS))
                if abs(detected_weight - weight_expected * WEIGHT_PER_GIFT_GRAMS) > 25:
                    if multi_slot_mode:
                        continue
                else:
                    if final_count is None:
                        final_count = weight_expected
                        review_reasons.append(
                            f"Число восстановлено по весу ({detected_weight} г = {weight_expected} шт.)"
                        )
                    elif final_count != weight_expected:
                        # Leading digit (e.g. '1' in '159x') can be occluded by the shield icon on 1x1 slots
                        if len(str(weight_expected)) > len(str(final_count)) and str(weight_expected).endswith(str(final_count)):
                            final_count = weight_expected
                        else:
                            review_reasons.append(
                                f"Расхождение OCR ({final_count}) и веса ({detected_weight} г = {weight_expected} шт.)"
                            )

            if final_count is None:
                if multi_slot_mode and cls_conf < 0.35:
                    continue
                final_count = 1
                review_reasons.append("Количество не распознано — проверьте вручную")
            elif ocr_uncertain and not review_reasons:
                review_reasons.append("Низкая уверенность OCR — проверьте число")

            if cls_uncertain:
                review_reasons.append("Спорный тип подарка — проверьте категорию")

            needs_review = len(review_reasons) > 0
            weight_grams = final_count * WEIGHT_PER_GIFT_GRAMS
            totals[cat] += final_count

            thumb = cv2.resize(slot_bgr, (96, 96), interpolation=cv2.INTER_AREA)
            ok, buf = cv2.imencode(".png", thumb)
            thumb_b64 = base64.b64encode(buf.tobytes()).decode("ascii") if ok else ""

            slots_out.append(
                SlotAnalysis(
                    slot_index=len(slots_out) + 1,
                    bbox=(int(x), int(y), int(w), int(h)),
                    category=cat,
                    category_ru=CATEGORY_LABELS_RU[cat],
                    subtype=subtype,
                    count=final_count,
                    weight_grams=weight_grams,
                    ocr_confidence=ocr_conf,
                    classification_confidence=cls_conf,
                    needs_review=needs_review,
                    review_reasons=review_reasons,
                    raw_ocr_texts=raw_texts,
                    detected_weight_grams=detected_weight,
                    thumbnail_b64=thumb_b64,
                )
            )

        total_gifts = sum(totals.values())
        total_weight_grams = total_gifts * WEIGHT_PER_GIFT_GRAMS

        return {
            "counts": totals,
            "total_gifts": total_gifts,
            "total_weight_grams": total_weight_grams,
            "total_weight_kg": round(total_weight_grams / 1000.0, 3),
            "slots_detected": len(slots_out),
            "needs_review_count": sum(1 for s in slots_out if s.needs_review),
            "templates_loaded": self.template_store.summary(),
            "slots": [
                {
                    "slot_index": s.slot_index,
                    "bbox": list(s.bbox),
                    "category": s.category,
                    "category_ru": s.category_ru,
                    "subtype": s.subtype,
                    "subtype_ru": SUBTYPE_LABELS_RU.get(s.subtype, s.category_ru),
                    "count": s.count,
                    "weight_grams": s.weight_grams,
                    "ocr_confidence": s.ocr_confidence,
                    "classification_confidence": s.classification_confidence,
                    "needs_review": s.needs_review,
                    "review_reasons": s.review_reasons,
                    "detected_weight_grams": s.detected_weight_grams,
                    "thumbnail_data_url": f"data:image/png;base64,{s.thumbnail_b64}" if s.thumbnail_b64 else "",
                }
                for s in slots_out
            ],
        }


def _is_inside(inner: Tuple[int, int, int, int], outer: Tuple[int, int, int, int], margin: int = 0) -> bool:
    ix, iy, iw, ih = inner
    ox, oy, ow, oh = outer
    return (
        ix >= ox - margin
        and iy >= oy - margin
        and ix + iw <= ox + ow + margin
        and iy + ih <= oy + oh + margin
    )


def _iou(a: Tuple[int, int, int, int], b: Tuple[int, int, int, int]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ax2, ay2 = ax1 + aw, ay1 + ah
    bx2, by2 = bx1 + bw, by1 + bh
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = (ix2 - ix1) * (iy2 - iy1)
    union = aw * ah + bw * bh - inter
    return inter / float(union) if union > 0 else 0.0


def _nms_boxes(boxes: List[Tuple[int, int, int, int]], iou_threshold: float) -> List[Tuple[int, int, int, int]]:
    ordered = sorted(boxes, key=lambda b: b[2] * b[3], reverse=True)
    kept: List[Tuple[int, int, int, int]] = []
    for box in ordered:
        if all(_iou(box, k) < iou_threshold for k in kept):
            kept.append(box)
    return kept


def _sort_reading_order(boxes: List[Tuple[int, int, int, int]]) -> List[Tuple[int, int, int, int]]:
    if not boxes:
        return []
    med_h = float(np.median([b[3] for b in boxes]))
    row_tol = max(16.0, med_h * 0.45)
    sorted_y = sorted(boxes, key=lambda b: b[1])
    rows: List[List[Tuple[int, int, int, int]]] = []
    for b in sorted_y:
        if not rows or abs(b[1] - rows[-1][0][1]) > row_tol:
            rows.append([b])
        else:
            rows[-1].append(b)
    out: List[Tuple[int, int, int, int]] = []
    for row in rows:
        out.extend(sorted(row, key=lambda b: b[0]))
    return out
