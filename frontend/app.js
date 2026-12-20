(() => {
  const WEIGHT_PER_GIFT_G = 200;
  const STORAGE_PRICES_KEY = "stalzone_gift_prices_v1";
  const STORAGE_API_KEY = "stalzone_gift_api_base_v1";

  const CATEGORIES = ["huge", "large", "other"];

  const els = {
    dropZone: document.getElementById("drop-zone"),
    fileInput: document.getElementById("file-input"),
    pickFileBtn: document.getElementById("pick-file-btn"),
    clearScreenshotBtn: document.getElementById("clear-screenshot-btn"),
    dropPlaceholder: document.getElementById("drop-placeholder"),
    previewContainer: document.getElementById("preview-container"),
    previewImg: document.getElementById("preview-img"),
    analyzeOverlay: document.getElementById("analyze-overlay"),
    analyzeStatusText: document.getElementById("analyze-status-text"),
    analysisBanner: document.getElementById("analysis-banner"),
    resetCountsBtn: document.getElementById("reset-counts-btn"),
    slotsSection: document.getElementById("slots-section"),
    slotsGrid: document.getElementById("slots-grid"),
    reviewBadge: document.getElementById("review-badge"),
    grandTotal: document.getElementById("grand-total"),
    totalGifts: document.getElementById("total-gifts"),
    totalWeight: document.getElementById("total-weight"),
    backendPill: document.getElementById("backend-pill"),
    backendStatusText: document.getElementById("backend-status-text"),
    apiBaseInput: document.getElementById("api-base-input"),
    apiSaveBtn: document.getElementById("api-save-btn"),
    prices: {
      huge: document.getElementById("price-huge"),
      large: document.getElementById("price-large"),
      other: document.getElementById("price-other"),
    },
    qtys: {
      huge: document.getElementById("qty-huge"),
      large: document.getElementById("qty-large"),
      other: document.getElementById("qty-other"),
    },
    subs: {
      huge: document.getElementById("sub-huge"),
      large: document.getElementById("sub-large"),
      other: document.getElementById("sub-other"),
    },
  };

  let currentPreviewUrl = null;
  let detectedSlots = [];
  let backendOnline = false;
  let audioCtx = null;

  function getAudioCtx() {
    if (!audioCtx && (window.AudioContext || window.webkitAudioContext)) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playClickSound(freq = 640) {
    try {
      const ctx = getAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.65, now + 0.045);
      gain.gain.setValueAtTime(0.045, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.055);
    } catch {
      // ignore audio errors
    }
  }

  function playDoneSound() {
    try {
      const ctx = getAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      [520, 680].forEach((f, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        const t = now + idx * 0.065;
        osc.frequency.setValueAtTime(f, t);
        gain.gain.setValueAtTime(0.032, t);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.12);
      });
    } catch {
      // ignore
    }
  }

  function getDefaultApiBase() {
    const saved = localStorage.getItem(STORAGE_API_KEY);
    if (saved) return saved.replace(/\/+$/, "");
    const { protocol, hostname, origin } = window.location;
    if (protocol.startsWith("http") && (hostname === "127.0.0.1" || hostname === "localhost")) {
      return origin;
    }
    return "http://127.0.0.1:8000";
  }

  function getApiBase() {
    return (els.apiBaseInput.value || getDefaultApiBase()).trim().replace(/\/+$/, "");
  }

  function formatNumber(num) {
    if (!Number.isFinite(num)) return "0";
    return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(num);
  }

  function loadPrices() {
    try {
      const raw = localStorage.getItem(STORAGE_PRICES_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      for (const cat of CATEGORIES) {
        if (parsed[cat] !== undefined && parsed[cat] !== null) {
          els.prices[cat].value = parsed[cat];
        }
      }
    } catch {
      // ignore corrupted storage
    }
  }

  function savePrices() {
    const data = {};
    for (const cat of CATEGORIES) {
      data[cat] = els.prices[cat].value;
    }
    localStorage.setItem(STORAGE_PRICES_KEY, JSON.stringify(data));
  }

  function recalculateTotals() {
    let grand = 0;
    let totalCount = 0;

    for (const cat of CATEGORIES) {
      const price = Math.max(0, parseFloat(els.prices[cat].value) || 0);
      const qty = Math.max(0, parseInt(els.qtys[cat].value, 10) || 0);
      const sub = price * qty;
      els.subs[cat].textContent = formatNumber(sub);
      grand += sub;
      totalCount += qty;
    }

    const weightGrams = totalCount * WEIGHT_PER_GIFT_G;
    const weightKg = weightGrams / 1000;

    els.grandTotal.textContent = formatNumber(grand);
    els.totalGifts.textContent = `${formatNumber(totalCount)} шт.`;
    els.totalWeight.textContent = `${formatNumber(weightGrams)} г (${formatNumber(weightKg)} кг)`;
  }

  function showBanner(text, type = "ok") {
    els.analysisBanner.textContent = text;
    els.analysisBanner.className = `analysis-banner banner-${type}`;
    els.analysisBanner.classList.remove("hidden");
  }

  function hideBanner() {
    els.analysisBanner.classList.add("hidden");
    els.analysisBanner.textContent = "";
  }

  function resetCountsOnly() {
    for (const cat of CATEGORIES) {
      els.qtys[cat].value = "0";
    }
    recalculateTotals();
  }

  function clearScreenshotAndResults() {
    if (currentPreviewUrl) {
      URL.revokeObjectURL(currentPreviewUrl);
      currentPreviewUrl = null;
    }
    els.previewImg.removeAttribute("src");
    els.previewContainer.classList.add("hidden");
    els.dropPlaceholder.classList.remove("hidden");
    els.clearScreenshotBtn.classList.add("hidden");
    els.analyzeOverlay.classList.add("hidden");
    els.fileInput.value = "";
    hideBanner();

    detectedSlots = [];
    els.slotsGrid.innerHTML = "";
    els.slotsSection.classList.add("hidden");
    els.reviewBadge.classList.add("hidden");

    resetCountsOnly();
  }

  function syncCountsFromSlots() {
    const totals = { huge: 0, large: 0, other: 0 };
    for (const slot of detectedSlots) {
      if (totals[slot.category] !== undefined) {
        totals[slot.category] += Math.max(0, parseInt(slot.count, 10) || 0);
      }
    }
    for (const cat of CATEGORIES) {
      els.qtys[cat].value = String(totals[cat]);
    }
    recalculateTotals();
  }

  function renderSlots() {
    els.slotsGrid.innerHTML = "";
    if (!detectedSlots.length) {
      els.slotsSection.classList.add("hidden");
      return;
    }

    els.slotsSection.classList.remove("hidden");
    const reviewCount = detectedSlots.filter((s) => s.needs_review).length;
    if (reviewCount > 0) {
      els.reviewBadge.textContent = `Требуют проверки: ${reviewCount}`;
      els.reviewBadge.classList.remove("hidden");
    } else {
      els.reviewBadge.classList.add("hidden");
    }

    detectedSlots.forEach((slot, index) => {
      const card = document.createElement("div");
      card.className = `slot-item${slot.needs_review ? " slot-review" : ""}`;

      const top = document.createElement("div");
      top.className = "slot-top";

      if (slot.thumbnail_data_url) {
        const img = document.createElement("img");
        img.className = "slot-thumb";
        img.src = slot.thumbnail_data_url;
        img.alt = `Слот ${slot.slot_index}`;
        top.appendChild(img);
      }

      const meta = document.createElement("div");
      meta.className = "slot-meta";
      const weightText = `${formatNumber(slot.count * WEIGHT_PER_GIFT_G)} г`;
      meta.innerHTML = `
        <strong>Слот #${slot.slot_index}</strong>
        <span>Вес: ${weightText}</span>
        <span>OCR: ${Math.round((slot.ocr_confidence || 0) * 100)}%</span>
      `;
      top.appendChild(meta);
      card.appendChild(top);

      const controls = document.createElement("div");
      controls.className = "slot-controls";

      const select = document.createElement("select");
      select.setAttribute("aria-label", `Категория слота ${slot.slot_index}`);
      [
        { value: "huge", label: "Огромный" },
        { value: "large", label: "Большой" },
        { value: "other", label: "Остальные" },
      ].forEach((opt) => {
        const option = document.createElement("option");
        option.value = opt.value;
        option.textContent = opt.label;
        if (opt.value === slot.category) option.selected = true;
        select.appendChild(option);
      });

      const countInput = document.createElement("input");
      countInput.type = "number";
      countInput.min = "0";
      countInput.step = "1";
      countInput.value = String(slot.count);
      countInput.setAttribute("aria-label", `Количество в слоте ${slot.slot_index}`);

      select.addEventListener("change", () => {
        detectedSlots[index].category = select.value;
        detectedSlots[index].needs_review = false;
        card.classList.remove("slot-review");
        syncCountsFromSlots();
      });

      countInput.addEventListener("input", () => {
        const val = Math.max(0, parseInt(countInput.value, 10) || 0);
        detectedSlots[index].count = val;
        meta.querySelector("span").textContent = `Вес: ${formatNumber(val * WEIGHT_PER_GIFT_G)} г`;
        syncCountsFromSlots();
      });

      controls.appendChild(select);
      controls.appendChild(countInput);
      card.appendChild(controls);

      if (slot.needs_review && slot.review_reasons && slot.review_reasons.length) {
        const warn = document.createElement("div");
        warn.className = "slot-warning";
        warn.textContent = `⚠ ${slot.review_reasons.join("; ")}`;
        card.appendChild(warn);
      }

      els.slotsGrid.appendChild(card);
    });
  }

  async function checkBackendHealth() {
    const base = getApiBase();
    els.backendPill.className = "status-pill status-checking";
    els.backendStatusText.textContent = "Проверка OCR-движка…";

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`${base}/api/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      backendOnline = true;
      const tmplCount = data?.templates_loaded?.total ?? 0;
      els.backendPill.className = "status-pill status-online";
      els.backendStatusText.textContent =
        tmplCount > 0
          ? `Локальный OCR онлайн (эталонов: ${tmplCount})`
          : "Локальный OCR онлайн";
    } catch {
      backendOnline = false;
      els.backendPill.className = "status-pill status-online";
      els.backendStatusText.textContent = "OCR в браузере (онлайн)";
    }
  }

  function applyAnalysisResult(data) {
    detectedSlots = Array.isArray(data.slots) ? data.slots : [];

    for (const cat of CATEGORIES) {
      const val = data.counts?.[cat] ?? 0;
      els.qtys[cat].value = String(val);
    }
    recalculateTotals();
    renderSlots();

    const engineNote = data.engine === "browser-tesseract" ? " (в браузере)" : "";

    if (data.slots_detected === 0) {
      showBanner(
        "Слоты с подарками не найдены. Попробуйте вставить более чёткий фрагмент инвентаря или введите количество вручную.",
        "warn"
      );
    } else if (data.needs_review_count > 0) {
      showBanner(
        `Распознано слотов: ${data.slots_detected}${engineNote} (всего ${data.total_gifts} шт.). Подсвечено для проверки: ${data.needs_review_count}.`,
        "warn"
      );
    } else {
      showBanner(
        `Успешно распознано слотов: ${data.slots_detected}${engineNote} • Всего подарков: ${data.total_gifts} шт. (${data.total_weight_kg} кг).`,
        "ok"
      );
    }
  }

  async function handleImageFile(file) {
    if (!file || !file.type.startsWith("image/")) {
      showBanner("Пожалуйста, выберите или вставьте изображение (PNG, JPG, WEBP, BMP).", "error");
      return;
    }

    if (currentPreviewUrl) {
      URL.revokeObjectURL(currentPreviewUrl);
    }
    currentPreviewUrl = URL.createObjectURL(file);
    els.previewImg.src = currentPreviewUrl;
    els.dropPlaceholder.classList.add("hidden");
    els.previewContainer.classList.remove("hidden");
    els.clearScreenshotBtn.classList.remove("hidden");
    hideBanner();

    if (els.analyzeStatusText) {
      els.analyzeStatusText.textContent = "Распознавание слотов и чисел…";
    }
    els.analyzeOverlay.classList.remove("hidden");

    try {
      let data = null;

      if (backendOnline) {
        try {
          const formData = new FormData();
          formData.append("file", file, file.name || "screenshot.png");
          const res = await fetch(`${getApiBase()}/api/analyze`, {
            method: "POST",
            body: formData,
          });
          if (!res.ok) {
            let detail = `Ошибка сервера (${res.status})`;
            try {
              const errJson = await res.json();
              if (errJson.detail) detail = errJson.detail;
            } catch {
              // ignore
            }
            throw new Error(detail);
          }
          data = await res.json();
        } catch {
          // Fallback to browser OCR if backend became unreachable
          backendOnline = false;
          els.backendPill.className = "status-pill status-online";
          els.backendStatusText.textContent = "OCR в браузере (онлайн)";
        }
      }

      if (!data) {
        if (!window.BrowserGiftOCR) {
          throw new Error("Модуль браузерного OCR не загрузился.");
        }
        data = await window.BrowserGiftOCR.analyzeImage(file, (statusMsg) => {
          if (els.analyzeStatusText) {
            els.analyzeStatusText.textContent = statusMsg;
          }
        });
      }

      applyAnalysisResult(data);
      playDoneSound();
    } catch (err) {
      showBanner(err?.message || "Не удалось распознать скриншот.", "error");
    } finally {
      els.analyzeOverlay.classList.add("hidden");
    }
  }

  // Subtle UI click sound on buttons, toggles & clan banner
  document.addEventListener("click", (e) => {
    const target = e.target.closest("button, summary, .clan-banner-btn");
    if (!target) return;
    if (target.id === "clear-screenshot-btn" || target.id === "reset-counts-btn") {
      playClickSound(480);
    } else {
      playClickSound(640);
    }
  });

  // Global Ctrl+V paste support
  document.addEventListener("paste", (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const blob = item.getAsFile();
        if (blob) {
          event.preventDefault();
          handleImageFile(blob);
          return;
        }
      }
    }
  });

  // Drag & Drop
  ["dragenter", "dragover"].forEach((evt) => {
    els.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropZone.classList.add("drag-over");
    });
  });

  ["dragleave", "drop"].forEach((evt) => {
    els.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropZone.classList.remove("drag-over");
    });
  });

  els.dropZone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) handleImageFile(file);
  });

  els.pickFileBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    els.fileInput.click();
  });

  els.dropZone.addEventListener("click", (e) => {
    if (e.target === els.dropZone || e.target.closest("#drop-placeholder")) {
      els.fileInput.click();
    }
  });

  els.fileInput.addEventListener("change", () => {
    const file = els.fileInput.files?.[0];
    if (file) handleImageFile(file);
  });

  els.clearScreenshotBtn.addEventListener("click", clearScreenshotAndResults);
  els.resetCountsBtn.addEventListener("click", resetCountsOnly);

  for (const cat of CATEGORIES) {
    els.prices[cat].addEventListener("input", () => {
      savePrices();
      recalculateTotals();
    });
    els.qtys[cat].addEventListener("input", recalculateTotals);
  }

  els.apiSaveBtn.addEventListener("click", () => {
    const val = getApiBase();
    localStorage.setItem(STORAGE_API_KEY, val);
    checkBackendHealth();
  });

  // Ambient snowfall effect
  function initSnowfall() {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = document.getElementById("snow-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    let width = (canvas.width = window.innerWidth);
    let height = (canvas.height = window.innerHeight);

    const flakes = Array.from({ length: 48 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      r: 1 + Math.random() * 2.2,
      speedY: 0.35 + Math.random() * 0.75,
      drift: (Math.random() - 0.5) * 0.4,
      alpha: 0.25 + Math.random() * 0.45,
    }));

    window.addEventListener("resize", () => {
      width = canvas.width = window.innerWidth;
      height = canvas.height = window.innerHeight;
    });

    function tick() {
      ctx.clearRect(0, 0, width, height);
      for (const f of flakes) {
        f.y += f.speedY;
        f.x += f.drift;
        if (f.y > height + 5) {
          f.y = -5;
          f.x = Math.random() * width;
        }
        if (f.x > width + 5) f.x = -5;
        if (f.x < -5) f.x = width + 5;

        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(230, 244, 255, ${f.alpha})`;
        ctx.fill();
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  // Init
  els.apiBaseInput.value = getDefaultApiBase();
  loadPrices();
  recalculateTotals();
  checkBackendHealth();
  initSnowfall();
})();
