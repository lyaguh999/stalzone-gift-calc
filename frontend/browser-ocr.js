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
            }
          },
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

  function parseWeightGrams(rawText, allowUnitlessDecimal = false, hintCount = null) {
    if (!rawText) return null;
    const text = String(rawText).toLowerCase().replace(/,/g, ".").replace(/\s+/g, "");
    const m = text.match(/(\d+)(?:\.(\d+))?(кг|kg|kr|kг|k0|к0|г|g|к|k)(?:\b|$)/);
    if (m) {
      const intPart = parseInt(m[1], 10);
      const fracStr = m[2];
      const unit = m[3];
      const isKg = ["кг", "kg", "kr", "kг", "k0", "к0", "к", "k"].includes(unit);
      if (isKg) {
        let grams = intPart * 1000;
        if (fracStr) {
          // Explicit rule: "11,4" => 11 kg + 400 g = 11400 g
          grams += Math.round(parseFloat(`0.${fracStr}`) * 1000);
        } else if (hintCount && intPart >= 10) {
          // Recover missed comma if e.g. "11,4" was read as "114" when count is ~57
          const shiftedGrams = Math.floor(intPart / 10) * 1000 + (intPart % 10) * 100;
          if (Math.round(shiftedGrams / WEIGHT_PER_GIFT_G) === hintCount) {
            grams = shiftedGrams;
          }
        }
        return grams >= 100 ? grams : null;
      }
      const grams = fracStr ? Math.round(parseFloat(`${intPart}.${fracStr}`)) : intPart;
      return grams >= 100 ? grams : null;
    }
    if (allowUnitlessDecimal) {
      const md = text.match(/(\d+)\.(\d{1,2})/);
      if (md) {
        const intPart = parseInt(md[1], 10);
        const fracVal = parseFloat(`0.${md[2]}`);
        const grams = intPart * 1000 + Math.round(fracVal * 1000);
        const expected = Math.round(grams / WEIGHT_PER_GIFT_G);
        if (expected >= 1 && Math.abs(grams - expected * WEIGHT_PER_GIFT_G) <= 25) {
          return grams;
        }
      }
    }
    return null;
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

  function imageToCanvas(img) {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return canvas;
  }

  /**
   * Detects Stalzone inventory grid lines (1x1 base cells) and merges adjacent cells
   * where no dividing border line exists (handling 2x1 and 2x2 gift slots accurately).
   */
  function detectSlotsFromCanvas(srcCanvas) {
    const W = srcCanvas.width;
    const H = srcCanvas.height;
    const ctx = srcCanvas.getContext("2d", { willReadFrequently: true });
    const imgData = ctx.getImageData(0, 0, W, H).data;

    // Compute luminance array
    const lum = new Uint8Array(W * H);
    for (let i = 0, p = 0; i < imgData.length; i += 4, p++) {
      lum[p] = Math.round(0.299 * imgData[i] + 0.587 * imgData[i + 1] + 0.114 * imgData[i + 2]);
    }

    // Find horizontal and vertical grid separator lines using true 1-2px dark trenches
    // (darker than BOTH sides, so object shadows never trigger false grid lines).
    const colValleyFrac = new Float32Array(W);
    for (let x = 3; x < W - 3; x++) {
      let valleys = 0;
      for (let y = 0; y < H; y++) {
        const c = lum[y * W + x];
        const left = lum[y * W + (x - 3)];
        const right = lum[y * W + (x + 3)];
        if (c < 34 && c + 3 <= left && c + 3 <= right) {
          valleys++;
        }
      }
      colValleyFrac[x] = valleys / H;
    }

    const rowValleyFrac = new Float32Array(H);
    for (let y = 3; y < H - 3; y++) {
      let valleys = 0;
      for (let x = 0; x < W; x++) {
        const c = lum[y * W + x];
        const top = lum[(y - 3) * W + x];
        const bot = lum[(y + 3) * W + x];
        if (c < 34 && c + 3 <= top && c + 3 <= bot) {
          valleys++;
        }
      }
      rowValleyFrac[y] = valleys / W;
    }

    function pickPeaks(fracArr, minFrac, minGap) {
      const peaks = [];
      let i = 0;
      while (i < fracArr.length) {
        if (fracArr[i] >= minFrac) {
          let bestIdx = i;
          let bestVal = fracArr[i];
          let j = i + 1;
          while (j < fracArr.length && fracArr[j] >= minFrac * 0.75) {
            if (fracArr[j] > bestVal) {
              bestVal = fracArr[j];
              bestIdx = j;
            }
            j++;
          }
          if (!peaks.length || bestIdx - peaks[peaks.length - 1] >= minGap) {
            peaks.push(bestIdx);
          }
          i = j;
        } else {
          i++;
        }
      }
      return peaks;
    }

    const minCell = Math.max(36, Math.round(Math.min(W, H) * 0.08));
    const xLines = pickPeaks(colValleyFrac, 0.22, minCell);
    const yLines = pickPeaks(rowValleyFrac, 0.22, minCell);

    // Filter to regular grid spacing and ensure edge cells up to 0 and W/H are included
    function normalizeGridLines(lines, limit) {
      if (!lines.length) return null;
      const diffs = [];
      for (let i = 1; i < lines.length; i++) {
        const d = lines[i] - lines[i - 1];
        if (d >= minCell && d <= limit * 0.65) diffs.push(d);
      }
      if (!diffs.length) return null;
      diffs.sort((a, b) => a - b);
      const base = diffs[Math.floor(diffs.length * 0.25)];
      if (base < minCell) return null;

      const withEdges = [...lines];
      if (withEdges[0] > base * 0.60) withEdges.unshift(0);
      if (limit - withEdges[withEdges.length - 1] > base * 0.60) withEdges.push(limit);

      const out = [withEdges[0]];
      for (let i = 1; i < withEdges.length; i++) {
        const gap = withEdges[i] - out[out.length - 1];
        if (gap >= base * 0.72 && gap <= base * 1.30) {
          out.push(withEdges[i]);
        } else if (gap > base * 1.65 && gap <= base * 2.45) {
          out.push(Math.round(out[out.length - 1] + gap / 2));
          out.push(withEdges[i]);
        } else if (gap > base * 1.30) {
          out.push(withEdges[i]);
        }
      }
      return out.length >= 2 ? out : null;
    }

    const gx = normalizeGridLines(xLines, W);
    const gy = normalizeGridLines(yLines, H);

    if (!gx || !gy || gx.length < 2 || gy.length < 2) {
      return [{ x: 0, y: 0, w: W, h: H }];
    }

    const cols = gx.length - 1;
    const rows = gy.length - 1;

    // Check if two horizontally adjacent cells have a dividing border line between them
    function hasVerticalBorder(c, r) {
      const bx = gx[c + 1];
      const y1 = gy[r] + 6;
      const y2 = gy[r + 1] - 6;
      if (y2 <= y1) return true;
      let borderPx = 0;
      const len = y2 - y1;
      for (let y = y1; y < y2; y++) {
        let minL = 255;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(W - 1, Math.max(0, bx + dx));
          const v = lum[y * W + xx];
          if (v < minL) minL = v;
        }
        const leftL = lum[y * W + Math.max(0, bx - 4)];
        const rightL = lum[y * W + Math.min(W - 1, bx + 4)];
        if (minL < 34 && minL + 2 <= leftL && minL + 2 <= rightL) borderPx++;
      }
      return borderPx / len >= 0.65;
    }

    function hasHorizontalBorder(c, r) {
      const by = gy[r + 1];
      const x1 = gx[c] + 6;
      const x2 = gx[c + 1] - 6;
      if (x2 <= x1) return true;
      let borderPx = 0;
      const len = x2 - x1;
      for (let x = x1; x < x2; x++) {
        let minL = 255;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.min(H - 1, Math.max(0, by + dy));
          const v = lum[yy * W + x];
          if (v < minL) minL = v;
        }
        const topL = lum[Math.max(0, by - 4) * W + x];
        const botL = lum[Math.min(H - 1, by + 4) * W + x];
        if (minL < 34 && minL + 2 <= topL && minL + 2 <= botL) borderPx++;
      }
      return borderPx / len >= 0.65;
    }

    // Flood-fill / merge connected cells without internal borders into slots (max 2x2)
    const visited = Array.from({ length: rows }, () => new Uint8Array(cols));
    const slots = [];

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (visited[r][c]) continue;

        let cEnd = c;
        while (cEnd + 1 < cols && !visited[r][cEnd + 1] && !hasVerticalBorder(cEnd, r) && cEnd - c < 1) {
          cEnd++;
        }

        let rEnd = r;
        while (rEnd + 1 < rows && rEnd - r < 1) {
          let canMergeRow = true;
          for (let cc = c; cc <= cEnd; cc++) {
            if (visited[rEnd + 1][cc] || hasHorizontalBorder(cc, rEnd)) {
              canMergeRow = false;
              break;
            }
          }
          if (!canMergeRow) break;
          rEnd++;
        }

        for (let rr = r; rr <= rEnd; rr++) {
          for (let cc = c; cc <= cEnd; cc++) {
            visited[rr][cc] = 1;
          }
        }

        const x = gx[c];
        const y = gy[r];
        const w = gx[cEnd + 1] - x;
        const h = gy[rEnd + 1] - y;
        if (w >= 28 && h >= 28) {
          slots.push({ x, y, w, h });
        }
      }
    }

    return slots.length ? slots : [{ x: 0, y: 0, w: W, h: H }];
  }

  function isSlotEmpty(srcCanvas, box) {
    const x1 = Math.max(0, Math.round(box.x + box.w * 0.2));
    const y1 = Math.max(0, Math.round(box.y + box.h * 0.2));
    const cw = Math.max(1, Math.round(box.w * 0.6));
    const ch = Math.max(1, Math.round(box.h * 0.6));
    const ctx = srcCanvas.getContext("2d", { willReadFrequently: true });
    const data = ctx.getImageData(x1, y1, cw, ch).data;

    let sum = 0;
    let sumSq = 0;
    const n = cw * ch;
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    return std < 8.5;
  }

  function makeUpscaledTextCrop(srcCanvas, rx, ry, rw, rh, modeOrThreshold, crisp = false) {
    const scale = rw < 65 ? 5.0 : Math.max(rw, rh) < 140 ? 4.0 : 2.8;
    const pad = 20;
    const cw = Math.max(1, Math.round(rw * scale));
    const ch = Math.max(1, Math.round(rh * scale));

    const out = document.createElement("canvas");
    out.width = cw + pad * 2;
    out.height = ch + pad * 2;
    const ctx = out.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.imageSmoothingEnabled = !crisp;
    if (!crisp) ctx.imageSmoothingQuality = "high";
    ctx.drawImage(srcCanvas, rx, ry, rw, rh, pad, pad, cw, ch);

    const imgData = ctx.getImageData(pad, pad, cw, ch);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      let v;
      if (modeOrThreshold === "white_iso") {
        // Isolates white/anti-aliased UI text (chroma <= 72 tolerates 4:2:0 JPEG color bleed from bags)
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        v = lum >= 132 && chroma <= 72 ? 0 : 255;
      } else if (modeOrThreshold === "gray_inv") {
        const stretched = Math.max(0, Math.min(255, (lum - 70) * 1.45));
        v = Math.round(255 - stretched);
      } else {
        v = lum >= modeOrThreshold ? 0 : 255;
      }
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
    ctx.putImageData(imgData, pad, pad);
    return out;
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
        if (y < maskY && x >= maskX) continue;
        const idx = (y * cw + x) * 4;
        const { h, s, v } = rgbToHsv(data[idx], data[idx + 1], data[idx + 2]);
        if (v < 0.17) continue;
        fg++;
        if ((h <= 18 || h >= 335) && s >= 0.35 && v >= 0.17) {
          red++;
        } else if (s <= 0.22 && v >= 0.33) {
          white++;
        } else if (v >= 0.26) {
          other++;
        } else {
          fg--;
        }
      }
    }

    if (fg < 12) {
      return { category: "other", conf: 0.3, uncertain: true };
    }

    const scores = {
      huge: Math.min(1, (red / fg) * 2.8),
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

  async function readSlotCount(worker, srcCanvas, box) {
    const aspect = box.w / Math.max(1, box.h);
    const xFracs = aspect >= 1.35 ? [0.66] : box.w >= 100 ? [0.64] : [0.46, 0.34];
    const yFrac = aspect >= 1.35 ? 0.28 : box.w >= 100 ? 0.16 : 0.26;

    await worker.setParameters({
      tessedit_pageseg_mode: window.Tesseract.PSM.SINGLE_LINE,
      tessedit_char_whitelist: "0123456789xX×%",
    });

    const candidates = [];
    let sawPercent = false;
    for (const xFrac of xFracs) {
      const rx = Math.round(box.x + box.w * xFrac);
      const ry = Math.round(box.y) + 1;
      const rw = Math.max(8, Math.round(box.w * (1 - xFrac)) - 1);
      const rh = Math.max(8, Math.round(box.h * yFrac) - 1);

      for (const [pass, crisp] of [["white_iso", false], ["gray_inv", false], [135, false], ["white_iso", true]]) {
        const crop = makeUpscaledTextCrop(srcCanvas, rx, ry, rw, rh, pass, crisp);
        const res = await worker.recognize(crop);
        const text = (res?.data?.text || "").trim();
        if (text.includes("%")) {
          sawPercent = true;
          continue;
        }
        const conf = (res?.data?.confidence || 0) / 100;
        const parsed = parseCountToken(text);
        if (parsed) {
          candidates.push({ ...parsed, conf });
          if (parsed.hasX && conf >= 0.88) break;
        }
      }
      if (sawPercent && !candidates.some((c) => c.hasX)) {
        return { count: null, hasX: false, conf: 0, uncertain: false, isNonGift: true };
      }
      if (candidates.some((c) => c.hasX && c.conf >= 0.88)) break;
    }

    // Fallback for tiny 1x1 slots: retry with PSM.SINGLE_WORD on 5x crisp white_iso
    if (!candidates.some((c) => c.hasX) && box.w < 100 && !sawPercent) {
      await worker.setParameters({
        tessedit_pageseg_mode: window.Tesseract.PSM.SINGLE_WORD,
        tessedit_char_whitelist: "0123456789xX×%",
      });
      const rx = Math.round(box.x + box.w * 0.44);
      const ry = Math.round(box.y) + 1;
      const rw = Math.max(8, Math.round(box.w * 0.56) - 1);
      const rh = Math.max(8, Math.round(box.h * 0.28) - 1);
      for (const [pass, crisp] of [["white_iso", true], ["gray_inv", true]]) {
        const crop = makeUpscaledTextCrop(srcCanvas, rx, ry, rw, rh, pass, crisp);
        const res = await worker.recognize(crop);
        const text = (res?.data?.text || "").trim();
        if (text.includes("%")) {
          sawPercent = true;
          continue;
        }
        const conf = (res?.data?.confidence || 0) / 100;
        const parsed = parseCountToken(text);
        if (parsed) candidates.push({ ...parsed, conf });
      }
    }

    if (!candidates.length) return { count: null, hasX: false, conf: 0, uncertain: true, isNonGift: sawPercent };

    const scores = new Map();
    const maxConf = new Map();
    const hasXByVal = new Map();
    for (const c of candidates) {
      const w = (c.hasX ? 1.6 : 0.7) * Math.max(c.conf, 0.2);
      scores.set(c.count, (scores.get(c.count) || 0) + w);
      maxConf.set(c.count, Math.max(maxConf.get(c.count) || 0, c.conf));
      if (c.hasX) hasXByVal.set(c.count, true);
    }

    let bestVal = null;
    let bestScore = -1;
    for (const [val, sc] of scores.entries()) {
      if (sc > bestScore) {
        bestScore = sc;
        bestVal = val;
      }
    }
    const conf = Math.min(0.99, maxConf.get(bestVal) || 0.5);
    const hasX = Boolean(hasXByVal.get(bestVal));
    return { count: bestVal, hasX, conf: Math.round(conf * 1000) / 1000, uncertain: conf < 0.60, isNonGift: sawPercent && !hasX };
  }

  async function readSlotWeight(worker, srcCanvas, box, hintCount = null) {
    const aspect = box.w / Math.max(1, box.h);
    let yStart = 0.68;
    let widthFracs = [0.58, 0.68, 0.78];
    if (aspect >= 1.35) {
      yStart = 0.70;
      widthFracs = [0.55];
    } else if (box.w >= 100) {
      yStart = 0.82;
      widthFracs = [0.38, 0.55];
    }

    const ry = Math.round(box.y + box.h * yStart);
    const rh = Math.max(8, Math.round(box.h * (1 - yStart)) - 2);
    const rx = Math.round(box.x) + 1;

    await worker.setParameters({
      tessedit_pageseg_mode: window.Tesseract.PSM.SINGLE_LINE,
      tessedit_char_whitelist: "0123456789.,kgr ",
    });

    const weightScores = new Map();
    for (const wf of widthFracs) {
      const rw = Math.max(8, Math.round(box.w * wf) - 1);
      for (const [pass, crisp] of [["white_iso", false], ["gray_inv", false], [125, false], ["white_iso", true]]) {
        const crop = makeUpscaledTextCrop(srcCanvas, rx, ry, rw, rh, pass, crisp);
        const res = await worker.recognize(crop);
        const text = (res?.data?.text || "").trim();
        const conf = Math.max(0.2, (res?.data?.confidence || 0) / 100);
        const wg = parseWeightGrams(text, true, hintCount);
        if (wg !== null) {
          weightScores.set(wg, (weightScores.get(wg) || 0) + conf);
        }
      }
    }

    if (!weightScores.size) return null;
    // If both e.g. 1200 (1,2) and 11200 (11,2) were seen, prefer the longer one (leading '1' is often dropped, rarely hallucinated)
    for (const wgLong of weightScores.keys()) {
      for (const wgShort of weightScores.keys()) {
        if (wgLong > wgShort && String(wgLong).endsWith(String(wgShort))) {
          weightScores.set(wgLong, weightScores.get(wgLong) + weightScores.get(wgShort));
        }
      }
    }
    let bestWg = null;
    let bestScore = -1;
    for (const [wg, sc] of weightScores.entries()) {
      if (sc > bestScore) {
        bestScore = sc;
        bestWg = wg;
      }
    }
    return bestWg;
  }

  async function analyzeImage(file, onStatus) {
    const worker = await ensureWorker(onStatus);
    const img = await loadImageFromFile(file);
    const srcCanvas = imageToCanvas(img);

    const rawBoxes = detectSlotsFromCanvas(srcCanvas);
    const multiSlot = rawBoxes.length > 1;
    const boxes = multiSlot ? rawBoxes.filter((b) => !isSlotEmpty(srcCanvas, b)) : rawBoxes;

    const totals = { huge: 0, large: 0, other: 0 };
    const slots = [];

    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      if (onStatus) {
        onStatus(`Распознавание слота ${i + 1} из ${boxes.length}…`);
      }

      const ocr = await readSlotCount(worker, srcCanvas, box);
      if (ocr.isNonGift) continue;

      const detectedWeight = await readSlotWeight(worker, srcCanvas, box, ocr.count);
      // Skip non-gift items whose weight is not a multiple of 200 g (e.g. 300 g, 500 g artifacts)
      if (detectedWeight !== null) {
        const expectedCheck = Math.max(1, Math.round(detectedWeight / WEIGHT_PER_GIFT_G));
        if (Math.abs(detectedWeight - expectedCheck * WEIGHT_PER_GIFT_G) > 25) {
          continue;
        }
      }

      if (multiSlot && !ocr.hasX && (detectedWeight === null || detectedWeight < 400)) {
        continue;
      }

      const cls = classifySlotFromCanvas(srcCanvas, box);

      const reasons = [];
      let finalCount = ocr.hasX ? ocr.count : null;

      if (detectedWeight !== null) {
        const expected = Math.max(1, Math.round(detectedWeight / WEIGHT_PER_GIFT_G));
        if (Math.abs(detectedWeight - expected * WEIGHT_PER_GIFT_G) <= 25) {
          if (finalCount === null) {
            finalCount = expected;
            reasons.push(`Число восстановлено по весу (${detectedWeight} г = ${expected} шт.)`);
          } else if (finalCount !== expected) {
            if (
              ocr.conf < 0.78 ||
              (String(expected).length > String(finalCount).length && String(expected).endsWith(String(finalCount)))
            ) {
              finalCount = expected;
            } else {
              reasons.push(`Расхождение OCR (${finalCount}) и веса (${detectedWeight} г = ${expected} шт.)`);
            }
          }
        }
      }

      if (finalCount === null) {
        if (multiSlot && cls.conf < 0.35) continue;
        finalCount = 1;
        reasons.push("Количество не распознано — проверьте вручную");
      } else if (ocr.uncertain && !reasons.length) {
        reasons.push("Низкая уверенность OCR — проверьте число");
      }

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
        ocr_confidence: ocr.conf,
        classification_confidence: cls.conf,
        needs_review: reasons.length > 0,
        review_reasons: reasons,
        detected_weight_grams: detectedWeight,
        thumbnail_data_url: makeThumbnail(srcCanvas, box),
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
