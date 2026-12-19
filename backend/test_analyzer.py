from pathlib import Path
import sys

import cv2
import numpy as np
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))

from analyzer import (
    GiftScreenshotAnalyzer,
    WEIGHT_PER_GIFT_GRAMS,
    _parse_count_token,
    _parse_weight_grams,
)
from main import app


def test_parse_count_token_x_is_multiplier():
    assert _parse_count_token("50x") == (50, True)
    assert _parse_count_token("167x") == (167, True)
    assert _parse_count_token("50 х") == (50, True)
    assert _parse_count_token("50×") == (50, True)
    assert _parse_count_token("4") == (4, False)


def test_parse_weight_grams():
    assert _parse_weight_grams("800 г") == 800
    assert _parse_weight_grams("1.6 кг") == 1600
    assert _parse_weight_grams("33,4 kg") == 33400


def _make_synthetic_inventory_png() -> bytes:
    """Creates a synthetic 3-slot dark inventory image with red/white/green gifts and Nx badges."""
    img = np.full((220, 620, 3), (22, 26, 34), dtype=np.uint8)

    slots = [
        (20, (35, 35, 210), "50x"),    # Red -> huge
        (220, (235, 235, 235), "12x"), # White -> large
        (420, (45, 185, 65), "167x"),  # Green -> other
    ]

    for x0, bgr_color, label in slots:
        y0, size = 20, 170
        # Slot background & border
        cv2.rectangle(img, (x0, y0), (x0 + size, y0 + size), (34, 40, 52), -1)
        cv2.rectangle(img, (x0, y0), (x0 + size, y0 + size), (120, 135, 160), 2)
        # Gift box in center
        cv2.rectangle(img, (x0 + 38, y0 + 48), (x0 + 132, y0 + 142), bgr_color, -1)
        # Ribbon
        cv2.rectangle(img, (x0 + 79, y0 + 48), (x0 + 91, y0 + 142), (240, 200, 60), -1)
        # Top-right Nx label
        (tw, _), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.85, 2)
        tx = x0 + size - tw - 8
        ty = y0 + 28
        cv2.putText(img, label, (tx, ty), cv2.FONT_HERSHEY_SIMPLEX, 0.85, (255, 255, 255), 2, cv2.LINE_AA)

    ok, buf = cv2.imencode(".png", img)
    assert ok
    return buf.tobytes()


def test_analyzer_end_to_end(tmp_path: Path):
    analyzer = GiftScreenshotAnalyzer(tmp_path)
    png_bytes = _make_synthetic_inventory_png()
    result = analyzer.analyze_image(png_bytes)

    assert result["slots_detected"] == 3
    assert result["counts"]["huge"] == 50
    assert result["counts"]["large"] == 12
    assert result["counts"]["other"] == 167
    assert result["total_gifts"] == 229
    assert result["total_weight_grams"] == 229 * WEIGHT_PER_GIFT_GRAMS


def test_api_endpoints():
    client = TestClient(app)
    health_resp = client.get("/api/health")
    assert health_resp.status_code == 200
    assert health_resp.json()["status"] == "ok"

    png_bytes = _make_synthetic_inventory_png()
    analyze_resp = client.post(
        "/api/analyze",
        files={"file": ("inventory.png", png_bytes, "image/png")},
    )
    assert analyze_resp.status_code == 200
    data = analyze_resp.json()
    assert data["counts"] == {"huge": 50, "large": 12, "other": 167}
    assert data["total_gifts"] == 229
