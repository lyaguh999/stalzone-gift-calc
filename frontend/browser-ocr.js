(() => {
  const WEIGHT_PER_GIFT_G = 200;
  const TESSERACT_CDN = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";

  const CATEGORY_LABELS_RU = {
    huge: "Огромный",
    large: "Большой",
    other: "Остальные",
  };

  let tesseractLoadPromise = null;
  let workerPromise = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (window.Tesseract) return resolve();
        existing.addEventListener("load", resolve, { once: true });
        existing.addEventListener("error", () => reject(new Error("Не удалось загрузить Tesseract.js")), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.crossOrigin = "anonymous";
      script.onload = resolve;
      script.onerror = () => reject(new Error("Не удалось загрузить Tesseract.js с CDN."));
      document.head.appendChild(script);
    });
  }

  async function ensureWorker(onStatus) {
    if (!tesseractLoadPromise) {
      tesseractLoadPromise = loadScript(TESSERACT_CDN);
    }
    if (onStatus) onStatus("Загрузка браузерного OCR…");
    await tesseractLoadPromise;

    if (!workerPromise) {
      workerPromise = (async () => {
        const worker = await window.Tesseract.createWorker("eng", 1, {
          logger: (m) => {
            if (!onStatus) return;
            if (m.status === "loading language traineddata" && typeof m.progress === "number") {
              onStatus(`Загрузка словаря OCR (${Math.round(m.progress * 100)}%)…`);
            } else if (m.status === "recognizing text" && typeof m.progress === "number") {
              onStatus(`Распознавание в браузере (${Math.round(m.progress * 100)}%)…`);
            }
          },
        });
        await worker.setParameters({
          tessedit_pageseg_mode: window.Tesseract.PSM.SPARSE_TEXT,
        });
        return worker;
      })();
    }
    return workerPromise;
  }

  function parseCountToken(rawText) {
    if (!rawText) return null;
    let cleaned = String(rawText).trim();
    cleaned = cleaned
      .replace(/[ХхX×*]/g, "x")
      .replace(/\s+/g, "");

    const mExact = cleaned.match(/^(\d{1,5})x$/);
    if (mExact) {
      const val = parseInt(mExact[1], 10);
      return val >= 1 ? { count: val, hasX: true } : null;
    }

    const mEmbed = cleaned.match(/(?<!\d)(\d{1,5})x\b/);
    if (mEmbed) {
      const val = parseInt(mEmbed[1], 10);
      return val >= 1 ? { count: val, hasX: true } : null;
    }

    const mDigits = cleaned.match(/^(\d{1,5})$/);
    if (mDigits) {
      const val = parseInt(mDigits[1], 10);
      return val >= 1 ? { count: val, hasX: false } : null;
    }
    return null;
  }

  function parseWeightGrams(rawText) {
    if (!rawText) return null;
    const text = String(rawText).toLowerCase().replace(/,/g, ".").replace(/\s+/g, "");
    const m = text.match(/(\d+(?:\.\d+)?)(кг|kg|kr|kг|k0|к0|г|g|к|k)(?:\b|$)/);
    if (!m) return null;
    const num = parseFloat(m[1]);
    if (!Number.isFinite(num) || num <= 0) return null;
    const unit = m[2];
    const isKg = ["кг", "kg", "kr", "kг", "k0", "к0", "к", "k"].includes(unit);
    const grams = Math.round(isKg ? num * 1000 : num);
    return grams >= 100 ? grams : null;
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Не удалось прочитать изображение."));
      };
      img.src = url;
    });
  }

  function buildPreprocessedCanvas(img, scale, mode) {
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, w, h);

    if (mode === "orig") return canvas;

    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    const threshold = mode === "inv_soft" ? 132 : 152;

    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      // Invert bright UI text -> black text on pure white background
      const v = lum >= threshold ? 0 : 255;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
    return canvas;
  }

  function rgbToHsv(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === rn) h = ((gn - bn) / d) % 6;
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : d / max;
    return { h, s, v: max };
  }

  function classifySlotFromCanvas(srcCanvas, box) {
    const x1 = Math.max(0, Math.round(box.x + box.w * 0.10));
    const y1 = Math.max(0, Math.round(box.y + box.h * 0.14));
    const x2 = Math.min(srcCanvas.width, Math.round(box.x + box.w * 0.90));
    const y2 = Math.min(srcCanvas.height, Math.round(box.y + box.h * 0.88));
    const cw = Math.max(1, x2 - x1);
    const ch = Math.max(1, y2 - y1);

    const ctx = srcCanvas.getContext("2d", { willReadFrequently: true });
    const data = ctx.getImageData(x1, y1, cw, ch).data;

    let fg = 0;
    let red = 0;
    let white = 0;
    let other = 0;

    const maskY = Math.round(ch * 0.28);
    const maskX = Math.round(cw * 0.55);

    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        // Mask top-right Nx text corner
        if (y < maskY && x >= maskX) continue;
        const idx = (y * cw + x) * 4;
        const { h, s, v } = rgbToHsv(data[idx], data[idx + 1], data[idx + 2]);
        // Skip dark inventory slot background
        if (v < 0.26) continue;
        fg++;
        if ((h <= 22 || h >= 332) && s >= 0.30 && v >= 0.28) {
          red++;
        } else if (s <= 0.22 && v >= 0.33) {
          white++;
        } else {
          other++;
        }
      }
    }

    if (fg < 12) {
      return { category: "other", conf: 0.3, uncertain: true };
    }

    const scores = {
      huge: Math.min(1, (red / fg) * 2.2),
      large: Math.min(1, (white / fg) * 2.0),
      other: Math.min(1, (other / fg) * 1.4),
    };
    const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [bestCat, bestScore] = sorted[0];
    const margin = bestScore - sorted[1][1];
    return {
      category: bestCat,
      conf: Math.round(bestScore * 1000) / 1000,
      uncertain: margin < 0.10 || bestScore < 0.35,
    };
  }

  function makeThumbnail(srcCanvas, box) {
    const thumb = document.createElement("canvas");
    thumb.width = 96;
    thumb.height = 96;
    const ctx = thumb.getContext("2d");
    ctx.fillStyle = "#070b14";
    ctx.fillRect(0, 0, 96, 96);
    ctx.drawImage(
      srcCanvas,
      Math.max(0, box.x),
      Math.max(0, box.y),
      Math.max(1, box.w),
      Math.max(1, box.h),
      0,
      0,
      96,
      96
    );
    return thumb.toDataURL("image/png");
  }

  function collectAnchors(words, scale) {
    const nxAnchors = [];
    const weightAnchors = [];

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const text = (w.text || "").trim();
      const conf = (w.confidence || 0) / 100;
      const bbox = w.bbox || { x0: 0, y0: 0, x1: 0, y1: 0 };
      const bx1 = bbox.x0 / scale;
      const by1 = bbox.y0 / scale;
      const bx2 = bbox.x1 / scale;
      const by2 = bbox.y1 / scale;

      const parsed = parseCountToken(text);
      if (parsed && parsed.hasX) {
        nxAnchors.push({ bx1, by1, bx2, by2, count: parsed.count, conf });
        continue;
      }

      // Check standalone weight token (e.g. "5,2kr", "35kg")
      const wgSingle = parseWeightGrams(text);
      if (wgSingle !== null) {
        weightAnchors.push({ bx1, by1, bx2, by2, grams: wgSingle, conf });
        continue;
      }

      // Check split weight pair (e.g. "12,6" + "kr")
      if (i + 1 < words.length) {
        const next = words[i + 1];
        const nextText = (next.text || "").trim();
        const combined = `${text}${nextText}`;
        const wgPair = parseWeightGrams(combined);
        if (wgPair !== null && Math.abs((next.bbox.y0 - bbox.y0) / scale) < 18) {
          weightAnchors.push({
            bx1,
            by1,
            bx2: next.bbox.x1 / scale,
            by2: Math.max(by2, next.bbox.y1 / scale),
            grams: wgPair,
            conf: Math.min(conf, (next.confidence || 0) / 100),
          });
          i++;
        }
      }
    }

    return { nxAnchors, weightAnchors };
  }

  function dedupeAnchors(anchors, tol = 18) {
    const out = [];
    for (const a of anchors) {
      const cx = (a.bx1 + a.bx2) / 2;
      const cy = (a.by1 + a.by2) / 2;
      const existing = out.find((e) => {
        const ecx = (e.bx1 + e.bx2) / 2;
        const ecy = (e.by1 + e.by2) / 2;
        return Math.abs(cx - ecx) < tol && Math.abs(cy - ecy) < tol;
      });
      if (!existing) {
        out.push(a);
      } else if ((a.conf || 0) > (existing.conf || 0)) {
        Object.assign(existing, a);
      }
    }
    return out;
  }

  async function analyzeImage(file, onStatus) {
    const worker = await ensureWorker(onStatus);
    const img = await loadImageFromFile(file);
    const origCanvas = buildPreprocessedCanvas(img, 1, "orig");
    const W = origCanvas.width;
    const H = origCanvas.height;

    const scale = Math.max(W, H) < 1000 ? 2.2 : 1.5;

    if (onStatus) onStatus("Распознавание слотов (проход 1/2)…");
    const pass1Canvas = buildPreprocessedCanvas(img, scale, "inv_hard");
    const res1 = await worker.recognize(pass1Canvas);

    if (onStatus) onStatus("Уточнение чисел и веса (проход 2/2)…");
    const pass2Canvas = buildPreprocessedCanvas(img, scale, "inv_soft");
    const res2 = await worker.recognize(pass2Canvas);

    const a1 = collectAnchors(res1?.data?.words || [], scale);
    const a2 = collectAnchors(res2?.data?.words || [], scale);

    const nxAnchors = dedupeAnchors([...a1.nxAnchors, ...a2.nxAnchors], 18);
    const weightAnchors = dedupeAnchors([...a1.weightAnchors, ...a2.weightAnchors], 22);

    // Fallback: if no Nx anchors found at all, treat whole image as 1 slot
    if (!nxAnchors.length) {
      const box = { x: 0, y: 0, w: W, h: H };
      const cls = classifySlotFromCanvas(origCanvas, box);
      const wg = weightAnchors.length ? Math.max(...weightAnchors.map((w) => w.grams)) : null;
      const count = wg ? Math.max(1, Math.round(wg / WEIGHT_PER_GIFT_G)) : 1;
      const reasons = wg
        ? [`Число восстановлено по весу (${wg} г = ${count} шт.)`]
        : ["Не удалось автоматически найти метки Nx — проверьте вручную"];

      return {
        engine: "browser-tesseract",
        counts: {
          huge: cls.category === "huge" ? count : 0,
          large: cls.category === "large" ? count : 0,
          other: cls.category === "other" ? count : 0,
        },
        total_gifts: count,
        total_weight_grams: count * WEIGHT_PER_GIFT_G,
        total_weight_kg: Math.round((count * WEIGHT_PER_GIFT_G) / 1000 * 1000) / 1000,
        slots_detected: 1,
        needs_review_count: 1,
        slots: [
          {
            slot_index: 1,
            bbox: [0, 0, W, H],
            category: cls.category,
            category_ru: CATEGORY_LABELS_RU[cls.category],
            count,
            weight_grams: count * WEIGHT_PER_GIFT_G,
            ocr_confidence: 0,
            classification_confidence: cls.conf,
            needs_review: true,
            review_reasons: reasons,
            detected_weight_grams: wg,
            thumbnail_data_url: makeThumbnail(origCanvas, box),
          },
        ],
      };
    }

    // Sort reading order
    nxAnchors.sort((a, b) => (Math.abs(a.by1 - b.by1) > 35 ? a.by1 - b.by1 : a.bx1 - b.bx1));

    const usedWeights = new Set();
    const estCell = Math.max(56, Math.round(Math.min(W, H) / 4));
    const totals = { huge: 0, large: 0, other: 0 };
    const slots = [];

    for (const nx of nxAnchors) {
      let bestWIdx = -1;
      let bestDist = Infinity;

      for (let wi = 0; wi < weightAnchors.length; wi++) {
        if (usedWeights.has(wi)) continue;
        const wa = weightAnchors[wi];
        if (wa.bx1 < nx.bx2 && wa.by2 > nx.by1) {
          const dx = nx.bx2 - wa.bx1;
          const dy = wa.by2 - nx.by1;
          if (dx >= 20 && dx <= estCell * 3.5 && dy >= 20 && dy <= estCell * 3.5) {
            const dist = dx + dy;
            if (dist < bestDist) {
              bestDist = dist;
              bestWIdx = wi;
            }
          }
        }
      }

      let box;
      let detectedWeight = null;
      if (bestWIdx !== -1) {
        usedWeights.add(bestWIdx);
        const wa = weightAnchors[bestWIdx];
        detectedWeight = wa.grams;
        const padX = Math.max(6, Math.round((nx.bx2 - wa.bx1) * 0.06));
        const padY = Math.max(6, Math.round((wa.by2 - nx.by1) * 0.07));
        const x1 = Math.max(0, Math.round(wa.bx1 - padX));
        const y1 = Math.max(0, Math.round(nx.by1 - padY));
        const x2 = Math.min(W, Math.round(nx.bx2 + padX));
        const y2 = Math.min(H, Math.round(wa.by2 + padY));
        box = { x: x1, y: y1, w: Math.max(10, x2 - x1), h: Math.max(10, y2 - y1) };
      } else {
        const x2 = Math.min(W, Math.round(nx.bx2 + 8));
        const y1 = Math.max(0, Math.round(nx.by1 - 8));
        const x1 = Math.max(0, x2 - estCell);
        const y2 = Math.min(H, y1 + estCell);
        box = { x: x1, y: y1, w: Math.max(10, x2 - x1), h: Math.max(10, y2 - y1) };
      }

      let finalCount = nx.count;
      const reasons = [];

      if (detectedWeight !== null) {
        const expected = Math.max(1, Math.round(detectedWeight / WEIGHT_PER_GIFT_G));
        if (Math.abs(detectedWeight - expected * WEIGHT_PER_GIFT_G) <= 25 && finalCount !== expected) {
          if (String(expected).length > String(finalCount).length && String(expected).endsWith(String(finalCount))) {
            finalCount = expected;
          } else {
            reasons.push(`Расхождение OCR (${finalCount}) и веса (${detectedWeight} г = ${expected} шт.)`);
          }
        }
      }

      const cls = classifySlotFromCanvas(origCanvas, box);
      if (cls.uncertain) {
        reasons.push("Спорный тип подарка — проверьте категорию");
      }

      totals[cls.category] += finalCount;

      slots.push({
        slot_index: slots.length + 1,
        bbox: [box.x, box.y, box.w, box.h],
        category: cls.category,
        category_ru: CATEGORY_LABELS_RU[cls.category],
        count: finalCount,
        weight_grams: finalCount * WEIGHT_PER_GIFT_G,
        ocr_confidence: Math.round((nx.conf || 0.7) * 1000) / 1000,
        classification_confidence: cls.conf,
        needs_review: reasons.length > 0,
        review_reasons: reasons,
        detected_weight_grams: detectedWeight,
        thumbnail_data_url: makeThumbnail(origCanvas, box),
      });
    }

    const totalGifts = totals.huge + totals.large + totals.other;
    const totalWeightGrams = totalGifts * WEIGHT_PER_GIFT_G;

    return {
      engine: "browser-tesseract",
      counts: totals,
      total_gifts: totalGifts,
      total_weight_grams: totalWeightGrams,
      total_weight_kg: Math.round((totalWeightGrams / 1000) * 1000) / 1000,
      slots_detected: slots.length,
      needs_review_count: slots.filter((s) => s.needs_review).length,
      slots,
    };
  }

  window.BrowserGiftOCR = { analyzeImage };
})();
