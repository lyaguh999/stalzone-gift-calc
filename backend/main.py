from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from analyzer import GiftScreenshotAnalyzer, WEIGHT_PER_GIFT_GRAMS

BASE_DIR = Path(__file__).resolve().parent.parent
ASSETS_DIR = Path(os.environ.get("GIFTS_ASSETS_DIR", str(BASE_DIR / "assets" / "gifts")))
FRONTEND_DIR = BASE_DIR / "frontend"
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB

app = FastAPI(
    title="Stalzone Gift Calculator API",
    description="Локальный OCR + CV анализатор скриншотов подарков Stalzone (ивент «Ёлочка»)",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

_analyzer: Optional[GiftScreenshotAnalyzer] = None


def get_analyzer() -> GiftScreenshotAnalyzer:
    global _analyzer
    if _analyzer is None:
        _analyzer = GiftScreenshotAnalyzer(ASSETS_DIR)
    return _analyzer


@app.get("/api/health")
def health() -> dict:
    analyzer = get_analyzer()
    return {
        "status": "ok",
        "weight_per_gift_grams": WEIGHT_PER_GIFT_GRAMS,
        "templates_loaded": analyzer.template_store.summary(),
    }


@app.post("/api/templates/reload")
def reload_templates() -> dict:
    analyzer = get_analyzer()
    analyzer.template_store._last_signature = None
    analyzer.template_store.reload_if_needed()
    return {
        "status": "reloaded",
        "templates_loaded": analyzer.template_store.summary(),
    }


@app.post("/api/analyze")
async def analyze_screenshot(file: UploadFile = File(...)) -> dict:
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Пустой файл изображения.")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Файл слишком большой (максимум 25 МБ).")

    analyzer = get_analyzer()
    try:
        return analyzer.analyze_image(content)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Ошибка анализа изображения: {exc}") from exc


if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
