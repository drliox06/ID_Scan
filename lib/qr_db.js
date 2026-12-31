/* Tier 1 (ZXing-WASM + Adaptive) + Tier 2 (Phone QR) + Tier 3 (Offline MRZ) + DVHC 2-tier + SQL Insert */
(() => {
  'use strict';

  // Configure ZXing-WASM offline path immediately
  if (window.ZXingWASM?.prepareZXingModule) {
    window.ZXingWASM.prepareZXingModule({
      overrides: {
        locateFile: (p, prefix) => p.endsWith('.wasm') ? '/lib/zxing_reader.wasm' : prefix + p
      }
    });
  }

  // ==================== TEXT & DATE HELPERS ====================
  function normalizeVi(s) {
    if (!s) return '';
    return String(s)
      .trim()
      .toLowerCase()
      .replace(/đ/g, 'd')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripAdminPrefix(norm) {
    return norm
      .replace(/^(thanh pho|tp|tinh|t|quan|q|huyen|h|thi xa|tx|phuong|p|xa|x|thi tran|tt|dac khu)\s+/, '')
      .trim();
  }

  function normalizeRomanTail(norm) {
    const map = { 'i': '1', 'ii': '2', 'iii': '3', 'iv': '4', 'v': '5', 'vi': '6', 'vii': '7', 'viii': '8', 'ix': '9', 'x': '10' };
    return norm.replace(/\b(viii|vii|vi|iv|iii|ii|ix|i|v|x)$/i, m => map[m.toLowerCase()] || m);
  }

  function formatDmy(ddmmyyyy) {
    const d = (ddmmyyyy || '').replace(/\D/g, '');
    if (d.length !== 8) return ddmmyyyy || '';
    return `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4, 8)}`;
  }

  function dmyToYmd(dmy) {
    const s = (dmy || '').trim();
    const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (m) return `${m[3]}${m[2].padStart(2, '0')}${m[1].padStart(2, '0')}`;
    const digits = s.replace(/\D/g, '');
    if (digits.length === 8) {
      if (parseInt(digits.slice(4, 8), 10) >= 1900) {
        return digits.slice(4, 8) + digits.slice(2, 4) + digits.slice(0, 2);
      }
      return digits;
    }
    return '';
  }

  // ==================== IMAGE PREPROCESSING (SHARPEN + ADAPTIVE THRESHOLD) ====================
  function cropRegionToCanvas(src, rx, ry, rw, rh, scale = 1, maxDim = 1200) {
    const sx = Math.round(src.width * rx);
    const sy = Math.round(src.height * ry);
    const sw = Math.max(20, Math.round(src.width * rw));
    const sh = Math.max(20, Math.round(src.height * rh));
    const c = document.createElement('canvas');
    const sc = Math.min(scale, maxDim / Math.max(sw, sh));
    c.width = Math.max(40, Math.round(sw * sc));
    c.height = Math.max(40, Math.round(sh * sc));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
  }

  function buildAdaptiveThresholdImageData(canvas, blockRadius = 12, C = 8) {
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const gray = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
    }
    // Integral image for O(1) local mean
    const stride = w + 1;
    const integ = new Int32Array((w + 1) * (h + 1));
    for (let y = 1; y <= h; y++) {
      let rowSum = 0;
      const gOff = (y - 1) * w;
      const iOff = y * stride;
      const pOff = (y - 1) * stride;
      for (let x = 1; x <= w; x++) {
        rowSum += gray[gOff + x - 1];
        integ[iOff + x] = integ[pOff + x] + rowSum;
      }
    }
    const out = new ImageData(w, h);
    const od = out.data;
    for (let y = 0; y < h; y++) {
      const y1 = Math.max(0, y - blockRadius);
      const y2 = Math.min(h - 1, y + blockRadius);
      for (let x = 0; x < w; x++) {
        const x1 = Math.max(0, x - blockRadius);
        const x2 = Math.min(w - 1, x + blockRadius);
        const area = (x2 - x1 + 1) * (y2 - y1 + 1);
        const sum = integ[(y2 + 1) * stride + (x2 + 1)]
          - integ[y1 * stride + (x2 + 1)]
          - integ[(y2 + 1) * stride + x1]
          + integ[y1 * stride + x1];
        const mean = sum / area;
        const idx = y * w + x;
        const v = gray[idx] < (mean - C) ? 0 : 255;
        const p = idx * 4;
        od[p] = od[p + 1] = od[p + 2] = v;
        od[p + 3] = 255;
      }
    }
    return out;
  }

  function buildSharpenContrastImageData(canvas, contrast = 1.65) {
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const src = ctx.getImageData(0, 0, w, h);
    const d = src.data;
    const gray = new Float32Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      let g = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
      g = Math.max(0, Math.min(255, (g - 128) * contrast + 128));
      gray[i] = g;
    }
    const out = new ImageData(w, h);
    const od = out.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        let v = gray[idx];
        if (x > 0 && x < w - 1 && y > 0 && y < h - 1) {
          v = 5 * gray[idx] - gray[idx - 1] - gray[idx + 1] - gray[idx - w] - gray[idx + w];
          v = Math.max(0, Math.min(255, v));
        }
        const p = idx * 4;
        od[p] = od[p + 1] = od[p + 2] = v;
        od[p + 3] = 255;
      }
    }
    return out;
  }

  // ==================== TIER 1: ZXING-WASM + JSQR MULTI-PASS ====================
  async function tryDecodeImageData(imgData) {
    if (window.ZXingWASM?.readBarcodes) {
      try {
        const res = await window.ZXingWASM.readBarcodes(imgData, {
          formats: ['QRCode'],
          tryHarder: true,
          tryRotate: true,
          tryInvert: true,
          tryDownscale: true,
          binarizer: 'LocalAverage',
          maxNumberOfSymbols: 1
        });
        if (res && res.length && res[0].text && res[0].text.includes('|')) {
          return res[0].text;
        }
      } catch {}
    }
    if (typeof window.jsQR === 'function') {
      const r = window.jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
      if (r && r.data && r.data.includes('|')) return r.data;
    }
    return null;
  }

  async function decodeQrFromCanvasTier1(canvas, fastOnly = false) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    const regions = fastOnly
      ? [[0.68, 0.00, 0.32, 0.46, 1.8], [0.00, 0.00, 1.00, 1.00, 1.0]]
      : [
          [0.68, 0.00, 0.32, 0.46, 1.8], // Top-right QR zone
          [0.00, 0.54, 0.36, 0.46, 1.6], // Upside-down fallback
          [0.00, 0.00, 1.00, 1.00, 1.0]  // Full card
        ];

    for (const [rx, ry, rw, rh, sc] of regions) {
      const c = cropRegionToCanvas(canvas, rx, ry, rw, rh, sc, 960);
      const ctx = c.getContext('2d', { willReadFrequently: true });

      // Pass 1: Raw pixels (ZXing-WASM LocalAverage)
      let data = await tryDecodeImageData(ctx.getImageData(0, 0, c.width, c.height));
      if (data) return data;

      // Extra passes only on the small QR corner ROI (keeps failure fast < 350ms)
      if (!fastOnly && rw < 0.5 && rx > 0.5) {
        data = await tryDecodeImageData(buildSharpenContrastImageData(c, 1.75));
        if (data) return data;
        data = await tryDecodeImageData(buildAdaptiveThresholdImageData(c, 11, 8));
        if (data) return data;
      }
    }
    return null;
  }

  function parseCccdQrString(raw, source = 'pc_qr') {
    if (!raw || !raw.includes('|')) return null;
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 6) return null;
    const soCmt = parts[0].replace(/\D/g, '');
    if (soCmt.length < 9) return null;

    const soCmndCu = (parts[1] || '').replace(/\D/g, '');
    const hoVaTen = (parts[2] || '').trim().toUpperCase();
    const ngaySinh = formatDmy(parts[3] || '');
    const gtRaw = normalizeVi(parts[4] || '');
    const gioiTinh = (gtRaw === 'nu' || gtRaw === 'f' || gtRaw === 'female') ? 'F' : 'M';
    const diaChiGoc = (parts[5] || '').trim();
    const ngayCap = formatDmy(parts[6] || '');

    return {
      source,
      raw,
      soCmt,
      soCmndCu,
      hoVaTen,
      ngaySinh,
      gioiTinh,
      diaChiGoc,
      ngayCap
    };
  }

  // ==================== TIER 3: OFFLINE TD1 MRZ READER (OCR-B) + TIER 4: TESSERACT VIE ====================
  let tessWorkerPromise = null;
  let tessViWorkerPromise = null;
  let tessViState = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
  const tessViListeners = new Set();

  function notifyViOcrState(state) {
    tessViState = state;
    tessViListeners.forEach(fn => { try { fn(state); } catch {} });
  }

  async function getMrzWorker() {
    if (tessWorkerPromise) return tessWorkerPromise;
    if (!window.Tesseract?.createWorker) {
      throw new Error('Thư viện Tesseract.js chưa được tải.');
    }
    tessWorkerPromise = (async () => {
      let worker = null;
      try {
        worker = await window.Tesseract.createWorker('ocrb', 1, {
          workerPath: '/lib/tess/worker.min.js',
          corePath: '/lib/tess',
          langPath: '/lib/tess',
          cacheMethod: 'none'
        });
      } catch (e) {
        console.warn('[MRZ] Khong nap duoc ocrb.traineddata.gz, dung fallback eng:', e);
        worker = await window.Tesseract.createWorker('eng', 1, {
          workerPath: '/lib/tess/worker.min.js',
          corePath: '/lib/tess',
          langPath: '/lib/tess',
          cacheMethod: 'none'
        });
      }
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<',
        tessedit_pageseg_mode: '6',
        preserve_interword_spaces: '0'
      });
      return worker;
    })();
    return tessWorkerPromise;
  }

  async function getViOcrWorker() {
    if (tessViWorkerPromise) return tessViWorkerPromise;
    if (!window.Tesseract?.createWorker) {
      throw new Error('Thư viện Tesseract.js chưa được tải.');
    }
    notifyViOcrState('loading');
    tessViWorkerPromise = (async () => {
      try {
        const worker = await window.Tesseract.createWorker('vie', 1, {
          workerPath: '/lib/tess/worker.min.js',
          corePath: '/lib/tess',
          langPath: '/lib/tess',
          cacheMethod: 'none'
        });
        await worker.setParameters({
          tessedit_pageseg_mode: '6',
          preserve_interword_spaces: '1'
        });
        notifyViOcrState('ready');
        return worker;
      } catch (err) {
        tessViWorkerPromise = null;
        notifyViOcrState('error');
        throw err;
      }
    })();
    return tessViWorkerPromise;
  }

  // Tien xu ly ROI chuan hoa nen hoa van CCCD -> chu den/do dam tren nen trang sach cho Tesseract LSTM vie
  function buildCleanTextCanvas(srcCanvas, rx, ry, rw, rh, maxDim = 1500) {
    const c = cropRegionToCanvas(srcCanvas, rx, ry, rw, rh, 2.0, maxDim);
    const w = c.width, h = c.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const n = w * h;
    const ink = new Float32Array(n);

    // Ket hop min(R,G,B) + luma de CA chu den LAN so CCCD mau do dam noi bat tren nen xanh/hong nhat
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = d[p], g = d[p + 1], b = d[p + 2];
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      ink[i] = mn * 0.55 + luma * 0.45;
    }

    // Integral image uoc luong do sang nen cuc bo (loai bo bong do / loe sang khong deu)
    const stride = w + 1;
    const integ = new Float64Array((w + 1) * (h + 1));
    for (let y = 1; y <= h; y++) {
      let rowSum = 0;
      const gOff = (y - 1) * w;
      const iOff = y * stride;
      const pOff = (y - 1) * stride;
      for (let x = 1; x <= w; x++) {
        rowSum += ink[gOff + x - 1];
        integ[iOff + x] = integ[pOff + x] + rowSum;
      }
    }

    const rad = Math.max(16, Math.min(36, Math.round(Math.min(w, h) * 0.04)));
    for (let y = 0; y < h; y++) {
      const y1 = Math.max(0, y - rad);
      const y2 = Math.min(h - 1, y + rad);
      for (let x = 0; x < w; x++) {
        const x1 = Math.max(0, x - rad);
        const x2 = Math.min(w - 1, x + rad);
        const area = (x2 - x1 + 1) * (y2 - y1 + 1);
        const localMean = (integ[(y2 + 1) * stride + (x2 + 1)]
          - integ[y1 * stride + (x2 + 1)]
          - integ[(y2 + 1) * stride + x1]
          + integ[y1 * stride + x1]) / area;
        const idx = y * w + x;
        // Chuan hoa theo nen cuc bo (day nen sang ve ~255, giu net chu min anti-aliased)
        const bg = Math.max(55, localMean * 1.04);
        let v = (ink[idx] / bg) * 255.0;
        v = (v - 172) * 2.15 + 218;
        v = v < 0 ? 0 : (v > 255 ? 255 : Math.round(v));
        const p = idx * 4;
        d[p] = d[p + 1] = d[p + 2] = v;
        d[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  function mrzCharVal(ch) {
    if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) - 48;
    if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0) - 55;
    return 0; // '<'
  }

  function mrzCheckDigit(str) {
    const weights = [7, 3, 1];
    let sum = 0;
    for (let i = 0; i < str.length; i++) {
      sum += mrzCharVal(str[i]) * weights[i % 3];
    }
    return String(sum % 10);
  }

  function fixDigits(s) {
    return s.replace(/O/g, '0').replace(/Q/g, '0').replace(/D/g, '0')
      .replace(/I/g, '1').replace(/L/g, '1')
      .replace(/Z/g, '2').replace(/S/g, '5').replace(/G/g, '6').replace(/B/g, '8');
  }

  function fixLetters(s) {
    return s.replace(/0/g, 'O').replace(/1/g, 'I').replace(/2/g, 'Z')
      .replace(/5/g, 'S').replace(/6/g, 'G').replace(/8/g, 'B');
  }

  function cleanMrzNameLine(rawLine3) {
    // TD1 Line 3: SURNAME<<GIVEN<NAMES<<<<...
    // OCR MRZ co the nham '<' thanh 'K', 'X', 'C', 'S' (vd: NHIEN<<<< -> NHIENS, NGO<<CHAN<LONG<<< -> NGO CHAN KLONG KK)
    let s = fixLetters(String(rawLine3 || '').toUpperCase().replace(/[^A-Z0-9<]/g, ''));
    s = s.replace(/<+/g, ' ');
    let tokens = s.trim().split(/\s+/).filter(Boolean);
    while (tokens.length > 2) {
      const last = tokens[tokens.length - 1];
      if (/^[KXCSZ]{1,4}$/.test(last) || (last.length === 1 && !['A', 'E', 'I', 'O', 'U', 'Y'].includes(last))) {
        tokens.pop();
      } else {
        break;
      }
    }
    tokens = tokens.map((tok, idx) => {
      let t = tok;
      // Loai ky tu 'K' thua do '<' dinh ngay truoc phu am dau tu (Tieng Viet KHONG co cum KL, KN, KM, KT, KP, KB, KD, KV, KQ, KS, KX, KC, KR)
      if (idx > 0 && /^K(?=[BCDFGLMNPRSTVWXZ])/.test(t) && t.length >= 3) {
        t = t.slice(1);
      }
      // Tieng Viet KHONG BAO GIO ket thuc bang S, K, X, Z, F, J, W, Q, V (vd: NHIENS -> NHIEN, NHUNGK -> NHUNG, LIEMX -> LIEM)
      if (t.length >= 3) {
        t = t.replace(/[SKXZFJWQV]{1,3}$/, '');
      }
      // Loai phu am rac dinh sau am cuoi Tieng Viet da hoan chinh (giu nguyen NG/NH/CH; vd: TRANC -> TRAN, NHIENL -> NHIEN)
      if (t.length >= 4) {
        t = t.replace(/(NG|NH|CH|[AEIOUY][MPT])[BCDGLMRC]{1,3}$/, '$1');
        t = t.replace(/([AEIOUY]N)[BCDLMRC]{1,3}$/, '$1');
      }
      return t;
    }).filter(Boolean);
    return tokens.join(' ');
  }

  function parseMrzText(rawText) {
    const lines = String(rawText || '')
      .toUpperCase()
      .split(/\r?\n/)
      .map(l => l.replace(/[^A-Z0-9<]/g, '').trim())
      .filter(l => l.length >= 20);

    if (lines.length < 3) return null;

    // Find Line 1 starting with IDVNM (or I[D0]VNM)
    let idx1 = lines.findIndex(l => /^(I|1)[D0O]VNM/.test(l) || /VNM[0-9OILZSBG]{9}/.test(l));
    if (idx1 < 0) idx1 = 0;
    if (idx1 + 2 >= lines.length) return null;

    const l1 = lines[idx1].padEnd(30, '<');
    const l2 = lines[idx1 + 1].padEnd(30, '<');
    const l3 = lines[idx1 + 2];

    // Line 1: IDVNM + 9 digits + 1 check + 12-digit CCCD + << + check
    let soCmt = '';
    let cccdValid = false;
    const vnmPos = l1.indexOf('VNM');
    if (vnmPos >= 0) {
      const after = l1.slice(vnmPos + 3);
      const last9 = fixDigits(after.slice(0, 9));
      const chk9 = fixDigits(after.slice(9, 10));
      const full12 = fixDigits(after.slice(10, 22));
      if (/^\d{12}$/.test(full12)) {
        soCmt = full12;
        // If last9 passes check digit, trust its tail 9 digits
        if (/^\d{9}$/.test(last9) && mrzCheckDigit(last9) === chk9) {
          soCmt = full12.slice(0, 3) + last9;
          cccdValid = true;
        }
      }
    }
    if (!soCmt) {
      const m12 = fixDigits(l1).match(/\d{12}/);
      if (m12) soCmt = m12[0];
    }

    // Line 2: YYMMDD + check + Sex (M/F) + YYMMDD + check + VNM...
    const dob6 = fixDigits(l2.slice(0, 6));
    const dobChk = fixDigits(l2.slice(6, 7));
    const dobValid = /^\d{6}$/.test(dob6) && mrzCheckDigit(dob6) === dobChk;
    let ngaySinh = '';
    if (/^\d{6}$/.test(dob6)) {
      const yy = parseInt(dob6.slice(0, 2), 10);
      const mm = dob6.slice(2, 4);
      const dd = dob6.slice(4, 6);
      const curYY = new Date().getFullYear() % 100;
      const yyyy = (yy <= curYY ? 2000 + yy : 1900 + yy);
      if (parseInt(mm, 10) >= 1 && parseInt(mm, 10) <= 12 && parseInt(dd, 10) >= 1 && parseInt(dd, 10) <= 31) {
        ngaySinh = `${dd}/${mm}/${yyyy}`;
      }
    }

    const sexChar = l2.slice(7, 8);
    const gioiTinh = (sexChar === 'F') ? 'F' : (sexChar === 'M' ? 'M' : '');

    // Line 3: SURNAME<<GIVEN<NAMES<<<<
    const nameClean = cleanMrzNameLine(l3);
    if (!soCmt && !ngaySinh) return null;

    return {
      source: 'mrz',
      raw: `${l1}\n${l2}\n${l3}`,
      soCmt,
      soCmndCu: '',
      hoVaTen: nameClean,
      ngaySinh,
      gioiTinh: gioiTinh || 'M',
      sexExplicit: sexChar === 'M' || sexChar === 'F',
      diaChiGoc: '',
      ngayCap: '',
      cccdValid,
      dobValid
    };
  }

  async function decodeMrzFromCanvas(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    const worker = await getMrzWorker();
    // Crop bottom 38% where 3 MRZ lines sit on warped back-side CCCD
    const mrzCrop = cropRegionToCanvas(canvas, 0.01, 0.60, 0.98, 0.39, 1.35, 1600);
    const ctx = mrzCrop.getContext('2d', { willReadFrequently: true });

    // Try grayscale contrast-enhanced strip first
    const sharp = buildSharpenContrastImageData(mrzCrop, 1.55);
    ctx.putImageData(sharp, 0, 0);
    let r = await worker.recognize(mrzCrop);
    let parsed = parseMrzText(r?.data?.text || '');
    if (parsed && parsed.soCmt && parsed.dobValid) return parsed;

    // Fallback: adaptive threshold strip
    const mrzCrop2 = cropRegionToCanvas(canvas, 0.01, 0.60, 0.98, 0.39, 1.35, 1600);
    const adap = buildAdaptiveThresholdImageData(mrzCrop2, 13, 10);
    mrzCrop2.getContext('2d').putImageData(adap, 0, 0);
    const r2 = await worker.recognize(mrzCrop2);
    const parsed2 = parseMrzText(r2?.data?.text || '');
    return (parsed2 && parsed2.soCmt) ? parsed2 : parsed;
  }

  // ==================== TIER 4A: WINDOWS.MEDIA.OCR FRONT PARSER ====================
  let winOcrStatus = { ok: false, hasVietnamese: false, activeLang: '' };

  function stripLabelPrefix(line, regex) {
    return line.replace(regex, '').replace(/^[\s:.,\-/!|]+/, '').trim();
  }

  function parseFrontOcrLines(lines, hasVietnamese) {
    const cleanLines = (lines || []).map(l => String(l || '').trim()).filter(Boolean);
    if (!cleanLines.length) return null;
    const fullText = cleanLines.join('\n');

    // 1. So CCCD (12 chu so bat dau bang 0, hoac 9-12 so)
    let soCmt = '';
    const m12 = fullText.match(/\b(0\d{11})\b/);
    if (m12) {
      soCmt = m12[1];
    } else {
      const mAny = fullText.match(/\b(\d{12})\b/) || fullText.match(/\b(\d{9})\b/);
      if (mAny) soCmt = mAny[1];
    }

    // 2. Ngay sinh & Gioi tinh
    let ngaySinh = '';
    let gioiTinh = 'M';
    let hoVaTen = '';
    let diaChiParts = [];
    let collectingAddr = false;

    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i];
      const norm = normalizeVi(line);

      // Ho va ten (ho tro ca CCCD 2021 "Ho va ten / Full name" va The Can cuoc 2024 "Ho, chu dem va ten khai sinh")
      if (!hoVaTen && (norm.includes('ho va ten') || norm.includes('full name') || norm.includes('ten khai sinh') || norm.includes('ho chu dem') || /h[o0q]\s*v[aà]\s*t[eê]n/i.test(line))) {
        let inline = line
          .replace(/^.*?(?:full\s*name)[\s:.\/\-]*/i, '')
          .replace(/^.*?(?:t[eê]n\s*khai\s*sinh)[\s:.\/\-]*/i, '')
          .replace(/^.*?(?:h[oọ0q]\s*v[aà]\s*t[eêé]n)[\s:.\/\-]*/i, '')
          .replace(/^[\s:.,\-/!|]+/, '')
          .trim();
        const inNorm = normalizeVi(inline);
        if (inline && inline.length >= 4 && !/^\d+$/.test(inline) && !inNorm.includes('full name') && !inNorm.includes('ho va ten')) {
          hoVaTen = inline.toUpperCase();
        } else if (i + 1 < cleanLines.length) {
          const nxt = cleanLines[i + 1].trim();
          if (nxt && !normalizeVi(nxt).includes('ngay sinh') && !/\d{2}\/\d{2}\/\d{4}/.test(nxt)) {
            hoVaTen = nxt.toUpperCase();
          }
        }
      }

      // Ngay sinh
      if (!ngaySinh && (norm.includes('ngay sinh') || norm.includes('date of') || norm.includes('birth'))) {
        const md = line.match(/(\d{2}\/\d{2}\/\d{4})/);
        if (md) ngaySinh = md[1];
        else if (i + 1 < cleanLines.length) {
          const md2 = cleanLines[i + 1].match(/(\d{2}\/\d{2}\/\d{4})/);
          if (md2) ngaySinh = md2[1];
        }
      }

      // Gioi tinh
      if (norm.includes('gioi tinh') || norm.includes('sex') || norm.includes('quoc tich')) {
        if (/\bn[uưữứựü]\b/i.test(line) || /\bnu\b/.test(norm)) gioiTinh = 'F';
        else if (/\bnam\b/.test(norm)) gioiTinh = 'M';
      }

      // Bo qua Que quan khi chua vao Noi thuong tru
      if (norm.includes('que quan') || norm.includes('place of origin')) {
        collectingAddr = false;
        continue;
      }

      // Noi thuong tru / Noi cu tru
      if (norm.includes('noi thuong tru') || norm.includes('place of residence') || (norm.includes('place of') && norm.includes('residen')) || norm.includes('noi cu tru')) {
        collectingAddr = true;
        let rest = stripLabelPrefix(line, /^.*?(?:place\s*of\s*[a-z]*residen[a-z]*|n[oơ0]i\s*th[uưw][oơ0]ng\s*tr[uúü]|n[oơ0]i\s*c[uư]\s*tr[uú])[\s:.,\-!|'`]*/i);
        rest = rest.replace(/\d{2}\/\d{2}\/\d{4}/g, '').trim();
        if (rest && rest.length >= 2) diaChiParts.push(rest);
        continue;
      }

      if (collectingAddr) {
        // Bo qua nhan "Co gia tri den / Date of expiry" (ke ca khi OCR doc meo)
        if (norm.includes('gia tri den') || norm.includes('date of expiry') || /expiry|expir|abk/i.test(norm) || /^\d{2}\/\d{2}\/\d{4}$/.test(line)) {
          continue;
        }
        const cleaned = line
          .replace(/\b\d{2}\/\d{2}\/\d{4}\b/g, '')
          .replace(/.*?(?:date\s*of\s*expir\w*|c[oó]\s*gi[aá]\s*tr[iị]\s*[đd][eêế]n)[^,]*/gi, '')
          .trim();
        if (cleaned.length >= 2) diaChiParts.push(cleaned);
      }
    }

    // Fallback Ngay sinh: lay ngay co nam <= 2020 (tranh ngay het han >= 2025)
    if (!ngaySinh) {
      const allDates = fullText.match(/\d{2}\/\d{2}\/\d{4}/g) || [];
      for (const dt of allDates) {
        const yr = parseInt(dt.slice(6, 10), 10);
        if (yr >= 1920 && yr <= 2020) { ngaySinh = dt; break; }
      }
    }

    // Fallback Ho va ten: dong toan chu in hoa ngay sau dong chua so CCCD
    if (!hoVaTen && soCmt) {
      const idxId = cleanLines.findIndex(l => l.includes(soCmt));
      if (idxId >= 0) {
        for (let k = idxId + 1; k <= Math.min(cleanLines.length - 1, idxId + 3); k++) {
          const cand = cleanLines[k];
          const cn = normalizeVi(cand);
          if (cn.includes('ho va ten') || cn.includes('full name') || cn.includes('ngay sinh')) continue;
          if (/^[A-ZÀ-ỸĐ\s]{4,}$/.test(cand.toUpperCase()) && !/\d/.test(cand)) {
            hoVaTen = cand.toUpperCase();
            break;
          }
        }
      }
    }

    const diaChiGoc = diaChiParts.join(', ').replace(/,\s*,+/g, ', ').replace(/['`]/g, '').trim();
    if (!soCmt && !hoVaTen) return null;

    return {
      source: 'win_ocr',
      hasVietnamese: !!hasVietnamese,
      raw: fullText,
      soCmt,
      soCmndCu: '',
      hoVaTen,
      ngaySinh,
      gioiTinh,
      diaChiGoc,
      ngayCap: ''
    };
  }

  async function decodeFrontViaWindowsOcrRaw(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    const resp = await fetch('/api/ocr/front', {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) return null;
    return parseFrontOcrLines(data.lines || [], data.hasVietnamese);
  }

  // Uu tien Tesseract.js Tieng Viet (vie.traineddata.gz) tren ROI cot thong tin ben phai
  // (loai bo quoc huy, anh chan dung va dong "Co gia tri den / Date of expiry" goc duoi trai)
  async function decodeFrontViaWindowsOcr(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    let tessRes = null;
    try {
      const worker = await getViOcrWorker();
      // Cat cot thong tin ben phai cua the da nan phang (x: 27.5%..99%, y: 21%..98%)
      const roiCanvas = buildCleanTextCanvas(canvas, 0.275, 0.21, 0.715, 0.77, 1500);
      const r = await worker.recognize(roiCanvas);
      const lines = String(r?.data?.text || '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean);
      tessRes = parseFrontOcrLines(lines, true);
      if (tessRes) tessRes.ocrEngine = 'tesseract_vie';
    } catch (err) {
      console.warn('[Tesseract vie] Loi OCR mat truoc, fallback Windows OCR:', err);
    }

    // Neu Tesseract vie da doc du Ho ten + So CCCD -> tra ve luon (chuan dau Tieng Viet!)
    if (tessRes && tessRes.hoVaTen && tessRes.soCmt) {
      return tessRes;
    }

    // Neu thieu So CCCD hoac Ngay sinh (vd anh cat lech), lay bo sung chi phan SO tu Windows OCR
    try {
      const winRes = await decodeFrontViaWindowsOcrRaw(canvas);
      if (tessRes && winRes) {
        if (!tessRes.soCmt && winRes.soCmt) tessRes.soCmt = winRes.soCmt;
        if (!tessRes.ngaySinh && winRes.ngaySinh) tessRes.ngaySinh = winRes.ngaySinh;
        if (!tessRes.hoVaTen && winRes.hoVaTen) tessRes.hoVaTen = winRes.hoVaTen;
        if (!tessRes.diaChiGoc && winRes.diaChiGoc) tessRes.diaChiGoc = winRes.diaChiGoc;
        return tessRes;
      }
      return tessRes || winRes;
    } catch {
      return tessRes;
    }
  }

  function parseBackOcrLines(lines, hasVietnamese) {
    const cleanLines = (lines || []).map(l => String(l || '').trim()).filter(Boolean);
    if (!cleanLines.length) return null;
    const fullText = cleanLines.join('\n');

    // 1. Ngay cap (Mat sau CCCD 2021: "Ngay, thang, nam / Date, month, year" + dd/MM/yyyy,
    //    hoac The Can cuoc 2024: "Ngay cap / Date of issue")
    let ngayCap = '';
    const curYr = new Date().getFullYear() + 1;
    const isIssueYear = (yr) => yr >= 2014 && yr <= curYr;

    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i];
      const norm = normalizeVi(line);
      if (norm.includes('ngay thang nam') || norm.includes('date month year') ||
          norm.includes('ngay cap') || norm.includes('date of issue')) {
        const mInline = line.match(/(\d{2}\/\d{2}\/\d{4})/);
        if (mInline && isIssueYear(parseInt(mInline[1].slice(6, 10), 10))) {
          ngayCap = mInline[1];
          break;
        }
        if (i + 1 < cleanLines.length) {
          const mNext = cleanLines[i + 1].match(/(\d{2}\/\d{2}\/\d{4})/);
          if (mNext && isIssueYear(parseInt(mNext[1].slice(6, 10), 10))) {
            ngayCap = mNext[1];
            break;
          }
        }
      }
      // Dang "Ngay 23 thang 07 nam 2022"
      const mVi = norm.match(/ngay\s*(\d{1,2})\s*thang\s*(\d{1,2})\s*nam\s*(\d{4})/);
      if (mVi && isIssueYear(parseInt(mVi[3], 10))) {
        ngayCap = `${mVi[1].padStart(2, '0')}/${mVi[2].padStart(2, '0')}/${mVi[3]}`;
        break;
      }
    }
    if (!ngayCap) {
      const allDates = fullText.match(/\d{2}\/\d{2}\/\d{4}/g) || [];
      for (const dt of allDates) {
        const yr = parseInt(dt.slice(6, 10), 10);
        if (isIssueYear(yr)) { ngayCap = dt; break; }
      }
    }

    // 2. Noi cu tru (cho The Can cuoc mau moi 2024 chuyen Noi cu tru ra mat sau)
    let diaChiParts = [];
    let collectingAddr = false;
    for (let i = 0; i < cleanLines.length; i++) {
      const line = cleanLines[i];
      const norm = normalizeVi(line);
      if (norm.includes('noi cu tru') || norm.includes('place of residence')) {
        collectingAddr = true;
        const rest = stripLabelPrefix(line, /^.*?(?:place\s*of\s*[a-z]*residen[a-z]*|n[oơ0]i\s*c[uư]\s*tr[uú])[\s:.,\-!|'`]*/i);
        if (rest && rest.length >= 2) diaChiParts.push(rest);
        continue;
      }
      if (collectingAddr) {
        if (norm.includes('noi dang ky') || norm.includes('place of birth') ||
            norm.includes('ngay cap') || norm.includes('date of issue') ||
            norm.includes('cuc canh sat') || norm.includes('bo cong an')) {
          break;
        }
        if (line.length >= 2) diaChiParts.push(line);
      }
    }

    const diaChiGoc = diaChiParts.join(', ').replace(/,\s*,+/g, ', ').replace(/['`]/g, '').trim();
    if (!ngayCap && !diaChiGoc) return null;
    return { ngayCap, diaChiGoc, hasVietnamese: !!hasVietnamese, raw: fullText };
  }

  async function decodeBackViaWindowsOcr(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    // Uu tien Tesseract vie tren 62% phan tren mat sau (bo dai MRZ) de doc chuan Ngay cap & Noi cu tru 2024
    try {
      const worker = await getViOcrWorker();
      const upperClean = buildCleanTextCanvas(canvas, 0.02, 0.02, 0.96, 0.62, 1450);
      const r = await worker.recognize(upperClean);
      const lines = String(r?.data?.text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const parsed = parseBackOcrLines(lines, true);
      if (parsed && (parsed.ngayCap || parsed.diaChiGoc)) return parsed;
    } catch (e) {
      console.warn('[Tesseract vie] Loi OCR mat sau:', e);
    }

    // Fallback Windows OCR (chi de lay Ngay cap dang so dd/MM/yyyy)
    try {
      const upperCrop = cropRegionToCanvas(canvas, 0.0, 0.0, 1.0, 0.64, 1.15, 1400);
      const blob = await new Promise(resolve => upperCrop.toBlob(resolve, 'image/jpeg', 0.92));
      const resp = await fetch('/api/ocr/front', {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) return null;
      return parseBackOcrLines(data.lines || [], data.hasVietnamese);
    } catch {
      return null;
    }
  }

  // ==================== TWO-SIDE FUSION (OCR FRONT + MRZ/OCR BACK) ====================
  function levenshtein(a, b) {
    const s = String(a || '');
    const t = String(b || '');
    const m = s.length, n = t.length;
    if (!m) return n;
    if (!n) return m;
    const dp = new Int32Array(n + 1);
    for (let j = 0; j <= n; j++) dp[j] = j;
    for (let i = 1; i <= m; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= n; j++) {
        const tmp = dp[j];
        const cost = s[i - 1] === t[j - 1] ? 0 : 1;
        dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
        prev = tmp;
      }
    }
    return dp[n];
  }

  function stripViUpper(s) {
    return String(s || '')
      .toUpperCase()
      .replace(/Đ/g, 'D')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Lam sach ky tu Latin phi Tieng Viet ma Windows OCR hay nham (vd: NGUYÉN THÅO -> NGUYỄN THẢO)
  function sanitizeOcrViName(rawName) {
    if (!rawName) return '';
    return String(rawName)
      .toUpperCase()
      .replace(/Å/g, 'Ả')
      .replace(/Ä/g, 'Ă')
      .replace(/Ö/g, 'Ơ')
      .replace(/Ü/g, 'Ư')
      .replace(/Ñ/g, 'N')
      .replace(/Ç/g, 'C')
      .replace(/Ø/g, 'Ơ')
      .replace(/[^A-ZÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝĂĐĨŨƠƯẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼẾỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲỴỶỸ\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function hasVietnameseDiacritic(word) {
    return /[^A-Z0-9\s]/.test(String(word || '').toUpperCase());
  }

  const VN_SURNAME_MAP = {
    NGUYEN: 'NGUYỄN', TRAN: 'TRẦN', LE: 'LÊ', PHAM: 'PHẠM', HOANG: 'HOÀNG',
    HUYNH: 'HUỲNH', PHAN: 'PHAN', VU: 'VŨ', VO: 'VÕ', DANG: 'ĐẶNG',
    BUI: 'BÙI', DO: 'ĐỖ', HO: 'HỒ', NGO: 'NGÔ', DUONG: 'DƯƠNG',
    LY: 'LÝ', TRUONG: 'TRƯƠNG', LAM: 'LÂM', SON: 'SƠN', DINH: 'ĐINH',
    DOAN: 'ĐOÀN', TRINH: 'TRỊNH', TA: 'TẠ', TONG: 'TỐNG', LUONG: 'LƯƠNG',
    CHAU: 'CHÂU', QUACH: 'QUÁCH', THAI: 'THÁI', TRIEU: 'TRIỆU', NGHIEM: 'NGHIÊM',
    KIEN: 'KIÊN', DIEP: 'DIỆP', NHAN: 'NHÂN', QUAN: 'QUAN', MACH: 'MẠCH',
    TO: 'TÔ', TANG: 'TĂNG', HA: 'HÀ', CAO: 'CAO', MAI: 'MAI',
    DAO: 'ĐÀO', VUONG: 'VƯƠNG', PHUNG: 'PHÙNG', TRUON: 'TRƯƠNG', QUANG: 'QUANG',
    THACH: 'THẠCH', KIM: 'KIM', DANH: 'DANH', LIEU: 'LIỄU', HUA: 'HỨA'
  };

  const VN_COMMON_ACCENT_FIX = {
    'NGUYÉN': 'NGUYỄN', 'NGUYÊN': 'NGUYỄN', 'NGUYÈN': 'NGUYỄN',
    'TRÀN': 'TRẦN', 'TRÁN': 'TRẦN',
    'THÌ': 'THỊ', 'THÍ': 'THỊ', 'THÏ': 'THỊ',
    'VÀN': 'VĂN', 'VÁN': 'VĂN'
  };

  // Giai ma gioi tinh & nam sinh tu cau truc 12 so CCCD Viet Nam:
  // [0..2]: ma tinh, [3]: the ky + gioi tinh (0/1: 19xx M/F, 2/3: 20xx M/F, 4/5: 21xx M/F), [4..5]: YY
  function decodeCccdMetadata(soCmt) {
    const s = String(soCmt || '').replace(/\D/g, '');
    if (s.length !== 12) return null;
    const d3 = parseInt(s[3], 10);
    const yy = parseInt(s.slice(4, 6), 10);
    if (Number.isNaN(d3) || Number.isNaN(yy) || d3 > 9) return null;
    const century = 1900 + Math.floor(d3 / 2) * 100;
    const birthYear = century + yy;
    const curYr = new Date().getFullYear();
    if (birthYear < 1900 || birthYear > curYr) return null;
    return {
      birthYear,
      gioiTinh: (d3 % 2 === 0) ? 'M' : 'F'
    };
  }

  // Chuyen dau nguyen am tu tu OCR (co dau) sang khung ky tu ASCII chuan cua MRZ (vd: NHỰT/NHIJT -> giu khung NHUT)
  function transferDiacriticsToMrzWord(ocrWord, mrzWord, isSurname, gioiTinh) {
    const mrz = String(mrzWord || '').toUpperCase();
    const ocr = sanitizeOcrViName(ocrWord || '');
    const ocrAscii = stripViUpper(ocr);

    if (ocr && VN_COMMON_ACCENT_FIX[ocr] && stripViUpper(VN_COMMON_ACCENT_FIX[ocr]) === mrz) {
      return { word: VN_COMMON_ACCENT_FIX[ocr], changed: true, needsAccentCheck: false };
    }

    // Truong hop khop chinh xac khung chu cai (chi khac dau Tieng Viet)
    if (ocr && ocrAscii === mrz) {
      if (hasVietnameseDiacritic(ocr)) {
        // Neu la ho o vi tri 0 ma OCR doc sai dau (vd: NGUYÉN thay vi NGUYỄN), uu tien tu dien ho neu khac dau sai ro rang
        if (isSurname && VN_SURNAME_MAP[mrz] && ocr === mrz) {
          return { word: VN_SURNAME_MAP[mrz], changed: true, needsAccentCheck: false };
        }
        return { word: ocr, changed: false, needsAccentCheck: false };
      }
      // OCR khong co dau (vd: Windows OCR tieng Anh) -> tra ho / ten dem pho bien
      if (isSurname && VN_SURNAME_MAP[mrz]) {
        return { word: VN_SURNAME_MAP[mrz], changed: true, needsAccentCheck: false };
      }
      if (!isSurname && mrz === 'THI' && gioiTinh === 'F') {
        return { word: 'THỊ', changed: true, needsAccentCheck: false };
      }
      if (!isSurname && mrz === 'VAN' && gioiTinh === 'M') {
        return { word: 'VĂN', changed: true, needsAccentCheck: false };
      }
      return { word: mrz, changed: false, needsAccentCheck: false };
    }

    // Truong hop OCR doc sai ky tu (vd: IAM vs LAM, VIJ vs VU, NHIJT vs NHUT, TH vs THI):
    // Luon lay khung chu cai tu MRZ, sau do khoi phuc dau
    if (isSurname && VN_SURNAME_MAP[mrz]) {
      return { word: VN_SURNAME_MAP[mrz], changed: true, needsAccentCheck: false };
    }
    if (!isSurname && mrz === 'THI' && gioiTinh === 'F') {
      return { word: 'THỊ', changed: true, needsAccentCheck: false };
    }
    if (!isSurname && mrz === 'VAN' && gioiTinh === 'M') {
      return { word: 'VĂN', changed: true, needsAccentCheck: false };
    }

    // Thu anh xa ky tu co dau tu OCR sang MRZ neu cung nguyen am goc (vd: TRẦN vs TRAN, ĐẶNG vs DANG)
    if (ocr && hasVietnameseDiacritic(ocr)) {
      const mrzChars = Array.from(mrz);
      const ocrChars = Array.from(ocr);
      let transferred = false;
      let j = 0;
      for (let i = 0; i < mrzChars.length && j < ocrChars.length; i++) {
        const mc = mrzChars[i];
        // Tim ky tu gan nhat trong ocrChars co base ASCII == mc
        for (let k = j; k < Math.min(ocrChars.length, j + 3); k++) {
          if (stripViUpper(ocrChars[k]) === mc) {
            if (ocrChars[k] !== mc) {
              mrzChars[i] = ocrChars[k];
              transferred = true;
            }
            j = k + 1;
            break;
          }
        }
      }
      if (transferred) {
        return { word: mrzChars.join(''), changed: true, needsAccentCheck: false };
      }
    }

    return { word: mrz, changed: true, needsAccentCheck: true };
  }

  function fuseVietnameseName(ocrNameRaw, mrzNameRaw, gioiTinh) {
    const ocrClean = sanitizeOcrViName(ocrNameRaw || '');
    const mrzClean = stripViUpper(mrzNameRaw || '');
    if (!mrzClean) return { name: ocrClean, notes: [], needsAccentCheck: false, changed: false };
    if (!ocrClean) {
      const toks = mrzClean.split(' ').filter(Boolean);
      const mapped = toks.map((t, idx) => transferDiacriticsToMrzWord('', t, idx === 0, gioiTinh).word);
      return { name: mapped.join(' '), notes: ['Dùng Họ tên từ MRZ (chưa có OCR mặt trước)'], needsAccentCheck: true, changed: true };
    }

    const ocrTokens = ocrClean.split(' ').filter(Boolean);
    const mrzTokens = mrzClean.split(' ').filter(Boolean);
    const m = mrzTokens.length;
    const n = ocrTokens.length;

    // Can giong DP theo thu tu giua mrzTokens (chuan) va ocrTokens (co dau, co the thua/thieu tu rac)
    const INF = 1e6;
    const dp = Array.from({ length: m + 1 }, () => new Float64Array(n + 1).fill(INF));
    const bt = Array.from({ length: m + 1 }, () => new Int8Array(n + 1)); // 1: match, 2: skip OCR, 3: skip MRZ
    dp[0][0] = 0;
    for (let j = 1; j <= n; j++) { dp[0][j] = j * 1.1; bt[0][j] = 2; }
    for (let i = 1; i <= m; i++) { dp[i][0] = i * 3.0; bt[i][0] = 3; }

    for (let i = 1; i <= m; i++) {
      const mt = mrzTokens[i - 1];
      for (let j = 1; j <= n; j++) {
        const ot = stripViUpper(ocrTokens[j - 1]);
        const ed = levenshtein(mt, ot);
        const normCost = ed / Math.max(1, Math.max(mt.length, ot.length));
        const matchCost = dp[i - 1][j - 1] + (ed === 0 ? 0 : (normCost <= 0.65 ? 0.4 + ed * 0.6 : 4.0));
        const skipOcrCost = dp[i][j - 1] + (ot.length <= 2 ? 0.6 : 1.5);
        const skipMrzCost = dp[i - 1][j] + 3.0;

        if (matchCost <= skipOcrCost && matchCost <= skipMrzCost) {
          dp[i][j] = matchCost;
          bt[i][j] = 1;
        } else if (skipOcrCost <= skipMrzCost) {
          dp[i][j] = skipOcrCost;
          bt[i][j] = 2;
        } else {
          dp[i][j] = skipMrzCost;
          bt[i][j] = 3;
        }
      }
    }

    const alignedOcrForMrz = new Array(m).fill('');
    let ci = m, cj = n;
    while (ci > 0 || cj > 0) {
      const act = bt[ci][cj];
      if (act === 1) {
        const mt = mrzTokens[ci - 1];
        const otAscii = stripViUpper(ocrTokens[cj - 1]);
        const maxAllow = Math.max(2, Math.ceil(Math.max(mt.length, otAscii.length) * 0.65));
        if (levenshtein(mt, otAscii) <= maxAllow) {
          alignedOcrForMrz[ci - 1] = ocrTokens[cj - 1];
        }
        ci--; cj--;
      } else if (act === 2) {
        cj--;
      } else {
        ci--;
      }
    }

    const outWords = [];
    const wordFixes = [];
    let needsAccentCheck = false;
    let changed = (n !== m);

    for (let i = 0; i < m; i++) {
      const res = transferDiacriticsToMrzWord(alignedOcrForMrz[i], mrzTokens[i], i === 0, gioiTinh);
      outWords.push(res.word);
      if (res.needsAccentCheck) needsAccentCheck = true;
      if (res.changed) {
        changed = true;
        if (alignedOcrForMrz[i] && alignedOcrForMrz[i] !== res.word) {
          wordFixes.push(`${alignedOcrForMrz[i]}→${res.word}`);
        }
      }
    }

    const fusedName = outWords.join(' ').trim();
    const notes = [];
    if (wordFixes.length) {
      notes.push(`Họ tên sửa theo MRZ (${wordFixes.join(', ')})`);
    } else if (fusedName !== ocrClean) {
      notes.push(`Họ tên chuẩn hóa theo MRZ (${ocrClean} → ${fusedName})`);
    }
    return { name: fusedName, notes, needsAccentCheck, changed };
  }

  function nameTokenSimilarity(a, b) {
    const ta = new Set(stripViUpper(a).split(' ').filter(Boolean));
    const tb = new Set(stripViUpper(b).split(' ').filter(Boolean));
    if (!ta.size || !tb.size) return 0;
    let inter = 0;
    ta.forEach(w => {
      if (tb.has(w)) { inter++; return; }
      for (const w2 of tb) {
        if (levenshtein(w, w2) <= 1 && Math.max(w.length, w2.length) >= 3) { inter += 0.8; break; }
      }
    });
    return inter / Math.max(ta.size, tb.size);
  }

  function areSamePerson(frontData, backData) {
    if (!frontData || !backData) return false;
    const fCC = (frontData.soCmt || '').replace(/\D/g, '');
    const bCC = (backData.soCmt || '').replace(/\D/g, '');
    if (fCC.length >= 9 && bCC.length >= 9) {
      const ed = levenshtein(fCC, bCC);
      if (ed <= 2) return true;
      // Ca 2 deu co CCCD 12 so nhung khac nhau hoan toan -> kiem tra them ten & ngay sinh
      const nameSim = nameTokenSimilarity(frontData.hoVaTen, backData.hoVaTen);
      const dobSame = frontData.ngaySinh && backData.ngaySinh && frontData.ngaySinh === backData.ngaySinh;
      if (ed > 3 && !dobSame && nameSim < 0.45) return false;
      return dobSame || nameSim >= 0.55;
    }
    if (frontData.ngaySinh && backData.ngaySinh && frontData.ngaySinh === backData.ngaySinh) {
      const nameSim = nameTokenSimilarity(frontData.hoVaTen, backData.hoVaTen);
      if (nameSim >= 0.35 || !frontData.hoVaTen || !backData.hoVaTen) return true;
    }
    if (frontData.hoVaTen && backData.hoVaTen) {
      return nameTokenSimilarity(frontData.hoVaTen, backData.hoVaTen) >= 0.50;
    }
    return true;
  }

  function fuseFrontAndBack(frontData, backData) {
    if (!frontData) return backData;
    if (!backData) return frontData;

    const frontIsQr = frontData.source === 'phone_qr' || frontData.source === 'pc_qr';
    const notes = [];
    const warnings = [];
    const correctedFields = new Set();
    const conflictFields = new Set();

    // 1. So CCCD: QR > MRZ (check-digit OK) > OCR 12 so > MRZ raw > OCR
    const fCC = (frontData.soCmt || '').replace(/\D/g, '');
    const bCC = (backData.soCmt || '').replace(/\D/g, '');
    let soCmt = '';
    if (frontIsQr && fCC) {
      soCmt = fCC;
      if (bCC && bCC !== fCC) {
        warnings.push(`Cảnh báo: CCCD Mặt trước QR (${fCC}) khác MRZ Mặt sau (${bCC}) — kiểm tra đúng 2 mặt của 1 thẻ!`);
        conflictFields.add('soCmt');
      } else if (bCC && bCC === fCC) {
        notes.push('CCCD khớp 2 mặt ✓');
      }
    } else if (bCC.length === 12 && backData.cccdValid) {
      soCmt = bCC;
      if (fCC && fCC !== bCC) {
        notes.push(`Số CCCD: MRZ ✓ sửa OCR (${fCC} → ${bCC})`);
        correctedFields.add('soCmt');
      } else {
        notes.push('Số CCCD ✓ (MRZ check-digit)');
      }
    } else if (fCC.length === 12) {
      soCmt = fCC;
      if (bCC && bCC !== fCC) {
        warnings.push(`Số CCCD Mặt trước (${fCC}) ≠ Mặt sau (${bCC}) — hãy đối chiếu ảnh!`);
        conflictFields.add('soCmt');
      }
    } else {
      soCmt = bCC || fCC;
    }

    const cccdMeta = decodeCccdMetadata(soCmt);

    // 2. Gioi tinh: QR > CCCD 12-so (chu so thu 4) > MRZ > OCR
    let gioiTinh = frontData.gioiTinh || backData.gioiTinh || 'M';
    if (!frontIsQr) {
      if (cccdMeta) {
        if (gioiTinh !== cccdMeta.gioiTinh) {
          notes.push(`Giới tính sửa theo mã CCCD (${gioiTinh === 'M' ? 'Nam' : 'Nữ'} → ${cccdMeta.gioiTinh === 'M' ? 'Nam' : 'Nữ'})`);
          correctedFields.add('gioiTinh');
        }
        gioiTinh = cccdMeta.gioiTinh;
      } else if (backData.sexExplicit) {
        gioiTinh = backData.gioiTinh;
      }
    }

    // 3. Ngay sinh: QR > MRZ (dobValid) > khop nam sinh CCCD > OCR > MRZ
    let ngaySinh = '';
    const fDob = frontData.ngaySinh || '';
    const bDob = backData.ngaySinh || '';
    if (frontIsQr && fDob) {
      ngaySinh = fDob;
    } else if (bDob && backData.dobValid) {
      ngaySinh = bDob;
      if (fDob && fDob !== bDob) {
        notes.push(`Ngày sinh: MRZ ✓ sửa OCR (${fDob} → ${bDob})`);
        correctedFields.add('ngaySinh');
      } else {
        notes.push('Ngày sinh ✓ (MRZ check-digit)');
      }
    } else if (fDob && cccdMeta && parseInt(fDob.slice(6, 10), 10) === cccdMeta.birthYear) {
      ngaySinh = fDob;
    } else if (bDob && cccdMeta && parseInt(bDob.slice(6, 10), 10) === cccdMeta.birthYear) {
      ngaySinh = bDob;
      if (fDob && fDob !== bDob) {
        notes.push(`Ngày sinh: MRZ khớp năm CCCD (${fDob} → ${bDob})`);
        correctedFields.add('ngaySinh');
      }
    } else {
      ngaySinh = fDob || bDob;
    }

    if (ngaySinh && cccdMeta) {
      const dobYr = parseInt(ngaySinh.slice(6, 10), 10);
      if (dobYr && dobYr !== cccdMeta.birthYear) {
        warnings.push(`Năm sinh (${dobYr}) lệch với số CCCD (${cccdMeta.birthYear})!`);
        conflictFields.add('ngaySinh');
      }
    }

    // 4. Ho va ten: QR > Hop nhat OCR (co dau) + MRZ (khung chu chuan)
    let hoVaTen = '';
    let nameNeedsAccent = false;
    if (frontIsQr && frontData.hoVaTen) {
      hoVaTen = frontData.hoVaTen;
    } else if (backData.hoVaTen) {
      const nf = fuseVietnameseName(frontData.hoVaTen, backData.hoVaTen, gioiTinh);
      hoVaTen = nf.name;
      nameNeedsAccent = nf.needsAccentCheck;
      if (nf.notes.length) notes.push(...nf.notes);
      if (nf.changed) correctedFields.add('hoVaTen');
      if (nf.needsAccentCheck) {
        warnings.push('Kiểm tra dấu tiếng Việt ở Họ tên (một số từ lấy từ MRZ không dấu)');
      }
    } else {
      hoVaTen = sanitizeOcrViName(frontData.hoVaTen || '');
    }

    // 5. Dia chi: QR > OCR Mat truoc (CCCD 2021) > OCR Mat sau (Can cuoc 2024)
    const diaChiGoc = frontData.diaChiGoc || backData.diaChiGoc || '';
    if (!frontData.diaChiGoc && backData.diaChiGoc) {
      notes.push('Địa chỉ lấy từ Mặt sau (Thẻ Căn cước 2024)');
    }

    // 6. Ngay cap: QR > OCR Mat sau > OCR Mat truoc
    const ngayCap = frontData.ngayCap || backData.ngayCap || '';
    if (!frontData.ngayCap && backData.ngayCap) {
      notes.push(`Ngày cấp (${backData.ngayCap}) từ OCR Mặt sau ✓`);
      correctedFields.add('ngayCap');
    }

    return {
      source: frontIsQr ? frontData.source : 'fused',
      hasVietnamese: !!(frontData.hasVietnamese || backData.hasVietnamese),
      raw: `[FRONT]\n${frontData.raw || ''}\n[BACK]\n${backData.raw || ''}`,
      soCmt,
      soCmndCu: frontData.soCmndCu || backData.soCmndCu || '',
      hoVaTen,
      ngaySinh,
      gioiTinh,
      diaChiGoc,
      ngayCap,
      cccdValid: !!backData.cccdValid,
      dobValid: !!backData.dobValid,
      fusionMeta: {
        notes,
        warnings,
        correctedFields: Array.from(correctedFields),
        conflictFields: Array.from(conflictFields),
        nameNeedsAccent,
        frontSource: frontData.source,
        backSource: backData.source
      }
    };
  }

  // ==================== DVHC 3-TIER -> 2-TIER RESOLVER ====================
  let dvhcData = null;
  let customMap = {};
  let unitByCode = new Map();
  let unitSearchList = [];

  async function loadDvhcData() {
    try {
      const [r1, r2] = await Promise.all([
        fetch('/dvhc_map.json'),
        fetch('/api/dvhc/custom', { cache: 'no-store' }).catch(() => null)
      ]);
      if (r1.ok) {
        dvhcData = await r1.json();
        unitByCode.clear();
        unitSearchList = [];
        for (const u of (dvhcData.units || [])) {
          unitByCode.set(u.code, u);
          unitSearchList.push({
            ...u,
            norm: normalizeVi(u.full + ' ' + u.name + ' ' + u.code)
          });
        }
      }
      if (r2 && r2.ok) {
        customMap = (await r2.json()) || {};
      }
    } catch (err) {
      console.error('Khong tai duoc dvhc_map.json:', err);
    }
  }

  let provinceAliasCompact = {};

  function cleanOcrAddressPart(part) {
    if (!part) return '';
    return String(part)
      .replace(/Å|å/g, 'a')
      .replace(/ß/g, 'a')
      .replace(/\bph6\b/gi, 'pho')
      .replace(/\bkh0m\b/gi, 'khom')
      .replace(/\bphu0ng\b/gi, 'phuong')
      .replace(/\b([a-zA-ZÀ-ỹĐđ]+)0([a-zA-ZÀ-ỹĐđ]+)\b/g, '$1o$2')
      .trim();
  }

  function buildProvinceCompactMap() {
    provinceAliasCompact = {};
    if (!dvhcData?.provinceAlias) return;
    for (const [k, code] of Object.entries(dvhcData.provinceAlias)) {
      const compact = normalizeVi(k).replace(/\s+/g, '');
      if (compact && !provinceAliasCompact[compact]) {
        provinceAliasCompact[compact] = code;
      }
    }
  }

  function findProvinceCode(part) {
    if (!dvhcData || !part) return '';
    const cleaned = cleanOcrAddressPart(part);
    const n = normalizeVi(cleaned);
    const core = stripAdminPrefix(n);
    if (dvhcData.provinceAlias[core]) return dvhcData.provinceAlias[core];
    if (dvhcData.provinceAlias[n]) return dvhcData.provinceAlias[n];

    // So khop bo khoang trang (sua loi dinh chu nhu "BacLiéu" -> "baclieu")
    if (!Object.keys(provinceAliasCompact).length) buildProvinceCompactMap();
    const coreCompact = core.replace(/\s+/g, '');
    const nCompact = n.replace(/\s+/g, '');
    if (provinceAliasCompact[coreCompact]) return provinceAliasCompact[coreCompact];
    if (provinceAliasCompact[nCompact]) return provinceAliasCompact[nCompact];

    // So khop mo (Levenshtein <= 1 cho ten tinh >= 5 ky tu)
    if (coreCompact.length >= 5) {
      let bestCode = '', bestEd = 2;
      for (const [ck, code] of Object.entries(provinceAliasCompact)) {
        if (Math.abs(ck.length - coreCompact.length) > 2) continue;
        const ed = levenshtein(coreCompact, ck);
        const maxAllow = ck.length >= 9 ? 2 : 1;
        if (ed <= maxAllow && ed < bestEd) {
          bestEd = ed;
          bestCode = code;
        }
      }
      if (bestCode) return bestCode;
    }
    return '';
  }

  function matchCommuneCandidates(provCode, communeRaw, distRaw) {
    if (!dvhcData || !provCode || !communeRaw) return [];
    const cFull = normalizeRomanTail(normalizeVi(cleanOcrAddressPart(communeRaw)));
    const cCore = normalizeRomanTail(stripAdminPrefix(cFull));
    const dCore = distRaw ? stripAdminPrefix(normalizeVi(cleanOcrAddressPart(distRaw))) : '';

    const scored = new Map();
    const addScore = (code, score, partial) => {
      const prev = scored.get(code);
      if (!prev || score > prev.score) {
        scored.set(code, { code, score, partial });
      }
    };

    for (const m of dvhcData.mappings) {
      if (m.p !== provCode) continue;
      const mFull = normalizeRomanTail(m.o);
      const mCore = normalizeRomanTail(stripAdminPrefix(mFull));
      let s = 0;

      if (mFull === cFull) {
        s = 100;
      } else if (mCore === cCore && cCore.length >= 1) {
        const bothDigit = /^\d+$/.test(cCore) && /^\d+$/.test(mCore);
        if (!bothDigit || mFull.split(' ')[0] === cFull.split(' ')[0]) {
          s = 82;
        }
      } else if (cCore.length >= 4 && !/^\d+$/.test(cCore) && Math.abs(mCore.length - cCore.length) <= 1) {
        // Fuzzy fallback (sai 1 ky tu do OCR)
        if (levenshtein(mCore, cCore) <= 1) s = 72;
      }

      if (s > 0) {
        if (m.d) {
          const dComp = dCore.replace(/\s+/g, '');
          const mComp = m.d.replace(/\s+/g, '');
          if (dCore && (m.d === dCore || dCore.includes(m.d) || m.d.includes(dCore) || (dComp.length >= 5 && mComp === dComp))) {
            s += 25;
          } else if (dCore) {
            s -= 35;
          }
        }
        if (m.m === 1) s -= 6;
        if (s >= 50) addScore(m.c, s, m.m === 1);
      }
    }

    for (const u of dvhcData.units) {
      if (u.prov !== provCode) continue;
      const uFull = normalizeRomanTail(normalizeVi(u.name));
      const uCore = normalizeRomanTail(stripAdminPrefix(uFull));
      if (uFull === cFull) addScore(u.code, 92, false);
      else if (uCore === cCore && cCore.length >= 2) addScore(u.code, 76, false);
      else if (cCore.length >= 4 && !/^\d+$/.test(cCore) && Math.abs(uCore.length - cCore.length) <= 1 && levenshtein(uCore, cCore) <= 1) {
        addScore(u.code, 68, false);
      }
    }

    return Array.from(scored.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(x => ({ ...x, unit: unitByCode.get(x.code) }))
      .filter(x => x.unit);
  }

  function resolveAddressTo2Tier(rawAddr) {
    const out = {
      raw: rawAddr || '',
      best: null,
      candidates: [],
      detail: '',
      learnKey: '',
      isPartial: false,
      note: ''
    };
    if (!rawAddr || !dvhcData) return out;

    const parts = rawAddr.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length < 2) return out;

    const provPart = parts[parts.length - 1];
    const provCode = findProvinceCode(provPart);
    if (!provCode) {
      out.note = 'Không nhận diện được Tỉnh/TP từ: ' + provPart;
      return out;
    }

    const key3 = parts.length >= 3
      ? `${provCode}|${normalizeVi(parts[parts.length - 3])}|${normalizeVi(parts[parts.length - 2])}`
      : `${provCode}|${normalizeVi(parts[parts.length - 2])}|`;

    if (customMap[key3] && unitByCode.has(customMap[key3])) {
      const u = unitByCode.get(customMap[key3]);
      out.best = u;
      out.candidates = [{ code: u.code, score: 200, partial: false, unit: u }];
      out.detail = parts.length >= 4 ? parts.slice(0, parts.length - 3).join(', ') : '';
      out.learnKey = key3;
      out.note = 'Khớp theo quy đổi đã lưu';
      return out;
    }

    if (parts.length >= 3) {
      const commPart = parts[parts.length - 3];
      const distPart = parts[parts.length - 2];
      const cands3 = matchCommuneCandidates(provCode, commPart, distPart);
      if (cands3.length > 0 && cands3[0].score >= 75) {
        out.best = cands3[0].unit;
        out.candidates = cands3;
        out.detail = parts.slice(0, parts.length - 3).join(', ');
        out.learnKey = key3;
        out.isPartial = cands3.length > 1 && (cands3[0].partial || (cands3[0].score - cands3[1].score <= 10));
        out.note = out.isPartial
          ? 'ĐVHC cũ tách/gộp nhiều xã mới — kiểm tra chọn đúng:'
          : `Đã quy đổi 3 cấp (${commPart}, ${distPart}) → 2 cấp`;
        return out;
      }
    }

    const commPart2 = parts[parts.length - 2];
    const cands2 = matchCommuneCandidates(provCode, commPart2, '');
    if (cands2.length > 0) {
      out.best = cands2[0].unit;
      out.candidates = cands2;
      out.detail = parts.slice(0, parts.length - 2).join(', ');
      out.learnKey = `${provCode}|${normalizeVi(commPart2)}|`;
      out.isPartial = cands2.length > 1 && (cands2[0].score - cands2[1].score <= 10);
      out.note = `Đã quy đổi (${commPart2}) → 2 cấp`;
      return out;
    }

    out.learnKey = key3;
    out.detail = parts.length >= 4 ? parts.slice(0, parts.length - 3).join(', ') : '';
    out.note = 'Chưa tìm thấy tự động — gõ tìm ở ô ĐVHC 2 cấp bên dưới (sẽ tự nhớ cho lần sau)';
    return out;
  }

  function searchDvhcUnits(query, limit = 25) {
    const q = normalizeVi(query);
    if (!q) return unitSearchList.slice(0, limit);
    const tokens = q.split(' ').filter(Boolean);
    const res = [];
    for (const u of unitSearchList) {
      let ok = true;
      for (const t of tokens) {
        if (!u.norm.includes(t)) { ok = false; break; }
      }
      if (ok) {
        res.push(u);
        if (res.length >= limit) break;
      }
    }
    return res;
  }

  // ==================== UI & DB FORM CONTROLLER ====================
  let coursesList = [];
  let currentLearnKey = '';
  let lastAutoCodeTT = '';
  let currentFormSource = ''; // 'phone_qr' | 'pc_qr' | 'mrz' | ''

  function initDbModule() {
    const panel = document.getElementById('dbPanel');
    const btnToggleDb = document.getElementById('btnToggleDb');
    if (!panel || !btnToggleDb) return;

    const selCourse = document.getElementById('dbCourse');
    const btnRefreshCourses = document.getElementById('btnRefreshCourses');
    const inpSoHoSo = document.getElementById('dbSoHoSo');
    const inpHoTen = document.getElementById('dbHoTen');
    const inpCccd = document.getElementById('dbCccd');
    const inpCmndCu = document.getElementById('dbCmndCu');
    const inpNgaySinh = document.getElementById('dbNgaySinh');
    const selGioiTinh = document.getElementById('dbGioiTinh');
    const inpNgayCap = document.getElementById('dbNgayCap');
    const inpNoiCap = document.getElementById('dbNoiCap');
    const inpGhiChu = document.getElementById('dbGhiChu');

    const qrRawAddrEl = document.getElementById('dbQrRawAddr');
    const addrNoteEl = document.getElementById('dbAddrNote');
    const fusionBarEl = document.getElementById('dbFusionBar');
    const candBoxEl = document.getElementById('dbAddrCandidates');

    const inpDvhcTT = document.getElementById('dbDvhcTT');
    const hidCodeTT = document.getElementById('dbCodeTT');
    const dropTT = document.getElementById('dbDropTT');
    const inpChiTietTT = document.getElementById('dbChiTietTT');
    const chkFillDetail = document.getElementById('dbChkFillDetail');

    const chkSameAddr = document.getElementById('dbChkSameAddr');
    const inpDvhcCT = document.getElementById('dbDvhcCT');
    const hidCodeCT = document.getElementById('dbCodeCT');
    const dropCT = document.getElementById('dbDropCT');
    const inpChiTietCT = document.getElementById('dbChiTietCT');

    const dbStatus = document.getElementById('dbStatus');
    const ocrBadgeEl = document.getElementById('dbOcrBadge');
    const btnOcrCurrent = document.getElementById('btnOcrCurrent');
    const btnFuseSides = document.getElementById('btnFuseSides');
    const btnInsertDb = document.getElementById('btnInsertDb');
    const btnResetForm = document.getElementById('btnResetDbForm');
    let lastActiveCard = null;
    let lastFrontCard = null;
    let lastBackCard = null;
    let lastFrontData = null;
    let lastBackData = null;
    let pendingLocalCard = null;

    function getReadCanvas(card) {
      return card?.warpedCanvas || card?.outputCanvas || card?.srcCanvas || null;
    }

    function isBackCard(card) {
      if (!card) return false;
      if (card.yoloSide === 'mat_sau') return true;
      if (card.yoloSide === 'mat_truoc') return false;
      if (card.detectedSide === 'mat_sau') return true;
      if (card.detectedSide === 'mat_truoc') return false;
      return /mat[_ ]sau|back/i.test(card.name || '');
    }

    function isTempServerName(n) {
      return /^\d{8}_\d{6}_/.test(n || '');
    }

    function detectCardSide(card) {
      if (card.yoloSide) return card.yoloSide;
      if (card.detectedSide) return card.detectedSide;
      if (card.qrData?.source === 'mrz') return 'mat_sau';
      if (card.qrData?.source === 'phone_qr' || card.qrData?.source === 'pc_qr' || card.qrData?.source === 'win_ocr') return 'mat_truoc';
      if (/mat[_ ]sau|back/i.test(card.name || '')) return 'mat_sau';
      if (/mat[_ ]truoc|front/i.test(card.name || '')) return 'mat_truoc';
      return (lastFrontCard && lastFrontCard !== card) ? 'mat_sau' : 'mat_truoc';
    }

    function clearFieldHighlights() {
      [inpHoTen, inpCccd, inpNgaySinh, selGioiTinh, inpNgayCap].forEach(el => {
        if (!el) return;
        el.classList.remove('field-fused', 'field-conflict');
      });
      if (fusionBarEl) {
        fusionBarEl.className = 'fusion-bar';
        fusionBarEl.textContent = '';
      }
    }

    function renderFusionBar(fusionMeta) {
      clearFieldHighlights();
      if (!fusionMeta || !fusionBarEl) return;
      const fieldMap = {
        hoVaTen: inpHoTen,
        soCmt: inpCccd,
        ngaySinh: inpNgaySinh,
        gioiTinh: selGioiTinh,
        ngayCap: inpNgayCap
      };
      (fusionMeta.correctedFields || []).forEach(f => {
        if (fieldMap[f]) fieldMap[f].classList.add('field-fused');
      });
      (fusionMeta.conflictFields || []).forEach(f => {
        if (fieldMap[f]) {
          fieldMap[f].classList.remove('field-fused');
          fieldMap[f].classList.add('field-conflict');
        }
      });

      const hasWarn = (fusionMeta.warnings && fusionMeta.warnings.length > 0);
      const parts = [];
      if (fusionMeta.notes && fusionMeta.notes.length) parts.push(...fusionMeta.notes);
      if (hasWarn) parts.push(...fusionMeta.warnings.map(w => `⚠️ ${w}`));
      if (!parts.length) parts.push('Đã đối chiếu Mặt trước + Mặt sau ✓');

      fusionBarEl.className = 'fusion-bar show ' + (hasWarn ? 'warn' : 'ok');
      fusionBarEl.innerHTML = `<b>🔀 Hợp nhất 2 mặt:</b> <span>${parts.join(' · ')}</span>`;
    }

    async function decodeBackCardComplete(card) {
      const canvas = getReadCanvas(card);
      if (!canvas) return null;
      const [mrzRes, backOcrRes] = await Promise.all([
        decodeMrzFromCanvas(canvas).catch(() => null),
        decodeBackViaWindowsOcr(canvas).catch(() => null)
      ]);
      if (!mrzRes && !backOcrRes) return null;
      const merged = mrzRes ? { ...mrzRes } : {
        source: 'mrz',
        raw: '',
        soCmt: '',
        soCmndCu: '',
        hoVaTen: '',
        ngaySinh: '',
        gioiTinh: 'M',
        diaChiGoc: '',
        ngayCap: '',
        cccdValid: false,
        dobValid: false
      };
      if (backOcrRes) {
        if (backOcrRes.ngayCap) merged.ngayCap = backOcrRes.ngayCap;
        if (backOcrRes.diaChiGoc && !merged.diaChiGoc) merged.diaChiGoc = backOcrRes.diaChiGoc;
        merged.hasVietnamese = !!backOcrRes.hasVietnamese;
        merged.raw = [merged.raw, backOcrRes.raw].filter(Boolean).join('\n');
      }
      return merged;
    }

    function encodeUtf8Base64(str) {
      try {
        const bytes = new TextEncoder().encode(str || '');
        let bin = '';
        bytes.forEach(b => { bin += String.fromCharCode(b); });
        return btoa(bin);
      } catch { return ''; }
    }

    async function saveAlignedCanvasToServer(card, side, hoVaTen, soCC) {
      if (!card || !card.outputCanvas) return;
      try {
        const blob = await new Promise(resolve => card.outputCanvas.toBlob(resolve, 'image/jpeg', 0.96));
        if (!blob) return;
        const headers = {
          'Content-Type': 'image/jpeg',
          'X-Side': side || detectCardSide(card)
        };
        if (hoVaTen) headers['X-HoTen'] = encodeUtf8Base64(hoVaTen);
        if (soCC) headers['X-SoCC'] = soCC;
        if (card.serverName) headers['X-Overwrite-Name'] = encodeUtf8Base64(card.serverName);

        const resp = await fetch('/api/photos/save-card', {
          method: 'POST',
          headers,
          body: blob
        });
        const data = await resp.json();
        if (resp.ok && data.ok && data.file?.name) {
          card.serverName = data.file.name;
          card.name = data.file.name;
          card.savedToIdImg = true;
          card.detectedSide = side || detectCardSide(card);
          if (window.CCCD_REGISTER_SERVER_NAME) window.CCCD_REGISTER_SERVER_NAME(data.file.name, data.ver || data.file.ver || 0);
          if (window.CCCD_RENDER_ALL) window.CCCD_RENDER_ALL();
        }
      } catch (e) {
        console.warn('Loi luu anh can chinh vao ID_Img:', e);
      }
    }

    async function syncCardFilenameOnServer(card, side, hoVaTen, soCC, saveIfLocal = false) {
      if (!card || !hoVaTen || !soCC) return;
      try {
        if (card.serverName) {
          const resp = await fetch('/api/photos/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              oldName: card.serverName,
              hoVaTen,
              soCC,
              side
            })
          });
          const data = await resp.json();
          if (resp.ok && data.ok && data.newName) {
            card.serverName = data.newName;
            card.name = data.newName;
            card.savedToIdImg = true;
            card.detectedSide = side;
            if (window.CCCD_REGISTER_SERVER_NAME) window.CCCD_REGISTER_SERVER_NAME(data.newName, data.ver || 0);
            if (window.CCCD_RENDER_ALL) window.CCCD_RENDER_ALL();
          }
        } else if (saveIfLocal && card.outputCanvas) {
          await saveAlignedCanvasToServer(card, side, hoVaTen, soCC);
        }
      } catch (e) {
        console.warn('Loi dong bo ten file ID_Img:', e);
      }
    }

    async function loadOcrStatus() {
      const updateBadge = (state) => {
        if (!ocrBadgeEl) return;
        if (state === 'ready') {
          ocrBadgeEl.className = 'badge qr-ok';
          ocrBadgeEl.textContent = 'OCR TV (vie + ocrb) ✓';
          ocrBadgeEl.title = 'Tesseract.js Tiếng Việt (vie) + MRZ (ocrb) chạy offline đã sẵn sàng';
        } else if (state === 'loading') {
          ocrBadgeEl.className = 'badge';
          ocrBadgeEl.textContent = '⏳ Đang nạp OCR TV...';
        } else if (state === 'error') {
          ocrBadgeEl.className = 'badge rotated';
          ocrBadgeEl.textContent = 'OCR: Fallback';
        } else {
          ocrBadgeEl.className = 'badge qr-ok';
          ocrBadgeEl.textContent = 'OCR TV (vie) ✓';
          ocrBadgeEl.title = 'Tesseract.js Tiếng Việt (vie.traineddata.gz) + MRZ (ocrb.traineddata.gz) offline';
        }
      };
      tessViListeners.add(updateBadge);
      updateBadge(tessViState);
      winOcrStatus = { ok: true, hasVietnamese: true, activeLang: 'vie' };
    }

    function setDbStatus(type, text) {
      dbStatus.className = 'db-status ' + (type || '');
      dbStatus.textContent = text;
    }

    function setUnitSelection(which, unit) {
      if (which === 'TT') {
        hidCodeTT.value = unit ? unit.code : '';
        inpDvhcTT.value = unit ? `${unit.full} (${unit.code})` : '';
        if (chkSameAddr.checked) {
          hidCodeCT.value = hidCodeTT.value;
          inpDvhcCT.value = inpDvhcTT.value;
        }
      } else {
        hidCodeCT.value = unit ? unit.code : '';
        inpDvhcCT.value = unit ? `${unit.full} (${unit.code})` : '';
      }
    }

    function wireAutocomplete(inputEl, hiddenEl, dropEl, which) {
      const renderDrop = () => {
        const matches = searchDvhcUnits(inputEl.value, 20);
        dropEl.innerHTML = '';
        if (!matches.length) {
          dropEl.classList.remove('open');
          return;
        }
        matches.forEach(u => {
          const row = document.createElement('div');
          row.className = 'ac-item';
          row.innerHTML = `<span>${u.full}</span><small>${u.code}</small>`;
          row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            setUnitSelection(which, u);
            dropEl.classList.remove('open');
          });
          dropEl.appendChild(row);
        });
        dropEl.classList.add('open');
      };
      inputEl.addEventListener('focus', renderDrop);
      inputEl.addEventListener('input', () => {
        hiddenEl.value = '';
        renderDrop();
      });
      inputEl.addEventListener('blur', () => {
        setTimeout(() => dropEl.classList.remove('open'), 150);
      });
    }

    wireAutocomplete(inpDvhcTT, hidCodeTT, dropTT, 'TT');
    wireAutocomplete(inpDvhcCT, hidCodeCT, dropCT, 'CT');

    chkSameAddr.addEventListener('change', () => {
      const same = chkSameAddr.checked;
      inpDvhcCT.disabled = same;
      inpChiTietCT.disabled = same;
      if (same) {
        hidCodeCT.value = hidCodeTT.value;
        inpDvhcCT.value = inpDvhcTT.value;
        inpChiTietCT.value = inpChiTietTT.value;
      }
    });
    inpChiTietTT.addEventListener('input', () => {
      if (chkSameAddr.checked) inpChiTietCT.value = inpChiTietTT.value;
    });

    async function loadCourses() {
      selCourse.innerHTML = '<option value="">⏳ Đang tải khóa học từ SQL Server...</option>';
      try {
        const r = await fetch('/api/db/courses', { cache: 'no-store' });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || 'Lỗi kết nối SQL');
        coursesList = data.courses || [];
        selCourse.innerHTML = '';
        if (!coursesList.length) {
          selCourse.innerHTML = '<option value="">Không có khóa học nào đang mở</option>';
          return;
        }
        coursesList.forEach(c => {
          const opt = document.createElement('option');
          opt.value = c.MaKH;
          opt.textContent = `${c.MaKH} · ${c.TenKH} (${c.HangGPLX} · ${c.SoHV}/${c.TongSoHV} HV · KG ${c.NgayKG})`;
          selCourse.appendChild(opt);
        });
        syncSelectedCourse();
      } catch (err) {
        selCourse.innerHTML = '<option value="">⚠️ Lỗi kết nối SQL Server</option>';
        setDbStatus('err', 'Không kết nối được SQL Server: ' + (err.message || err));
      }
    }

    function getSelectedCourse() {
      return coursesList.find(c => c.MaKH === selCourse.value) || null;
    }

    async function syncSelectedCourse() {
      const c = getSelectedCourse();
      if (!c) return;
      try {
        const r = await fetch(`/api/db/next-sohoso?makh=${encodeURIComponent(c.MaKH)}`, { cache: 'no-store' });
        const data = await r.json();
        if (data.ok && data.soHoSo) inpSoHoSo.value = data.soHoSo;
      } catch {
        inpSoHoSo.value = c.NextSoHoSo || '001';
      }
      if (inpCccd.value.trim()) checkDuplicateCccd();
    }

    async function checkDuplicateCccd() {
      const c = getSelectedCourse();
      const cccd = inpCccd.value.trim();
      if (!cccd) return;
      try {
        const makh = c ? c.MaKH : '';
        const r = await fetch(`/api/db/check-cccd?makh=${encodeURIComponent(makh)}&cccd=${encodeURIComponent(cccd)}`, { cache: 'no-store' });
        const data = await r.json();
        if (data.ok && data.exists && Array.isArray(data.matches) && data.matches.length > 0) {
          const shown = data.matches.slice(0, 3).map(m => {
            const khLabel = m.maKhoaHoc || m.tenKH || 'Chưa rõ khóa';
            const hsPart = m.soHoSo ? `HS ${m.soHoSo}` : '';
            const hangPart = m.hangGPLX ? m.hangGPLX : '';
            const datePart = m.ngayNhan ? m.ngayNhan : '';
            const info = [hsPart, hangPart, datePart].filter(Boolean).join(' · ');
            return info ? `${khLabel} (${info})` : khLabel;
          });
          const extra = data.matches.length > 3 ? ` và +${data.matches.length - 3} hồ sơ khác` : '';
          const personName = data.matches[0].hoVaTen ? ` (${data.matches[0].hoVaTen})` : '';
          const inCurNote = data.existsInCourse ? ' [trùng khóa đang chọn]' : '';
          setDbStatus(
            'warn',
            `⚠️ CCCD ${cccd}${personName} đã có trong DB (${data.count} hồ sơ${inCurNote}): ${shown.join('; ')}${extra} — vẫn bấm Lưu DB bình thường!`
          );
        }
      } catch {}
    }

    selCourse.addEventListener('change', syncSelectedCourse);
    btnRefreshCourses.addEventListener('click', loadCourses);
    inpCccd.addEventListener('blur', checkDuplicateCccd);

    function applyParsedToForm(dataObj, customOkText = '') {
      if (!dataObj) return;
      panel.classList.add('open');
      currentFormSource = dataObj.source || 'pc_qr';

      clearFieldHighlights();

      inpHoTen.value = dataObj.hoVaTen || '';
      inpCccd.value = dataObj.soCmt || '';
      inpCmndCu.value = dataObj.soCmndCu || '';
      inpNgaySinh.value = dataObj.ngaySinh || '';
      selGioiTinh.value = dataObj.gioiTinh || 'M';
      inpNgayCap.value = dataObj.ngayCap || '';
      inpNoiCap.value = '00';

      if (dataObj.fusionMeta) {
        renderFusionBar(dataObj.fusionMeta);
      }

      if (dataObj.source === 'mrz') {
        qrRawAddrEl.textContent = dataObj.diaChiGoc || '(Đọc từ 3 dòng MRZ mặt sau — chưa có địa chỉ)';
        if (dataObj.diaChiGoc) {
          const resolvedBack = resolveAddressTo2Tier(dataObj.diaChiGoc);
          currentLearnKey = resolvedBack.learnKey || '';
          lastAutoCodeTT = resolvedBack.best ? resolvedBack.best.code : '';
          setUnitSelection('TT', resolvedBack.best);
          addrNoteEl.textContent = resolvedBack.note || '';
          addrNoteEl.className = 'addr-note' + (resolvedBack.isPartial || !resolvedBack.best ? ' warn' : ' ok');
        } else {
          addrNoteEl.textContent = 'Chụp thêm Mặt trước để tự hợp nhất dấu Họ tên & Địa chỉ, hoặc gõ tìm ĐVHC bên dưới';
          addrNoteEl.className = 'addr-note warn';
          candBoxEl.innerHTML = '';
          setUnitSelection('TT', null);
          inpChiTietTT.value = '';
          inpChiTietCT.value = '';
          currentLearnKey = '';
          lastAutoCodeTT = '';
        }
        const capNote = dataObj.ngayCap ? ` · Ngày cấp ${dataObj.ngayCap}` : '';
        setDbStatus('warn', `⚠️ Đọc từ MRZ mặt sau (${dataObj.soCmt}${capNote}) — chụp thêm Mặt trước để tự hợp nhất 2 mặt!`);
        checkDuplicateCccd();
        return;
      }

      qrRawAddrEl.textContent = dataObj.diaChiGoc || '(Không có địa chỉ)';
      const resolved = resolveAddressTo2Tier(dataObj.diaChiGoc);
      currentLearnKey = resolved.learnKey || '';
      lastAutoCodeTT = resolved.best ? resolved.best.code : '';

      setUnitSelection('TT', resolved.best);
      const detVal = chkFillDetail.checked ? (resolved.detail || '') : '';
      inpChiTietTT.value = detVal;
      if (chkSameAddr.checked) inpChiTietCT.value = detVal;

      addrNoteEl.textContent = resolved.note || '';
      addrNoteEl.className = 'addr-note' + (resolved.isPartial || !resolved.best ? ' warn' : ' ok');

      candBoxEl.innerHTML = '';
      if (resolved.candidates && resolved.candidates.length > 1) {
        resolved.candidates.forEach(cand => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'cand-chip';
          b.textContent = `${cand.unit.full} (${cand.unit.code})`;
          b.addEventListener('click', () => setUnitSelection('TT', cand.unit));
          candBoxEl.appendChild(b);
        });
      }

      if (dataObj.source === 'fused') {
        const hasWarn = dataObj.fusionMeta?.warnings?.length > 0;
        const msg = customOkText || (hasWarn
          ? `🔀 Đã hợp nhất 2 mặt (${dataObj.hoVaTen} · ${dataObj.soCmt}) — kiểm tra các ô tô vàng trước khi Lưu!`
          : `✅ Đã hợp nhất 2 mặt (OCR Mặt trước + MRZ Mặt sau): ${dataObj.hoVaTen} · CCCD ${dataObj.soCmt}`);
        setDbStatus(hasWarn ? 'warn' : 'ok', msg);
        checkDuplicateCccd();
        return;
      }

      if (dataObj.source === 'win_ocr') {
        const engLabel = dataObj.ocrEngine === 'tesseract_vie' ? 'OCR Tiếng Việt (Tesseract vie)' : 'OCR Tiếng Việt';
        const warnTxt = dataObj.hasVietnamese
          ? `⚠️ Đọc bằng ${engLabel} (${dataObj.soCmt || 'chưa rõ số'}) — chụp thêm Mặt sau để tự đối chiếu MRZ & Ngày cấp!`
          : `⚠️ Đọc bằng OCR (${winOcrStatus.activeLang || 'en-US'}, chưa có dấu TV) — chụp thêm Mặt sau để đối chiếu MRZ!`;
        setDbStatus('warn', warnTxt);
        checkDuplicateCccd();
        return;
      }

      const srcLabel = dataObj.source === 'phone_qr' ? 'QR trực tiếp từ ĐT ⚡' : 'QR (ZXing-WASM)';
      setDbStatus('ok', customOkText || `✅ Đã đọc ${srcLabel}: ${dataObj.hoVaTen} · CCCD ${dataObj.soCmt}`);
      checkDuplicateCccd();
    }

    async function tryAutoFuseAndSync() {
      if (!lastFrontData || !lastBackData) return null;
      if (!areSamePerson(lastFrontData, lastBackData)) return null;

      const fused = fuseFrontAndBack(lastFrontData, lastBackData);
      if (lastFrontCard) lastFrontCard.qrData = fused;
      if (lastBackCard) lastBackCard.qrData = fused;
      applyParsedToForm(fused);

      // Dong bo lai ten file chuan sau hop nhat cho CA 2 mat tren server
      if (fused.hoVaTen && fused.soCmt) {
        if (lastFrontCard) await persistDecodedCard(lastFrontCard, 'mat_truoc', fused.hoVaTen, fused.soCmt);
        if (lastBackCard && lastBackCard !== lastFrontCard) {
          await persistDecodedCard(lastBackCard, 'mat_sau', fused.hoVaTen, fused.soCmt);
        }
      }
      if (window.CCCD_RENDER_ALL) window.CCCD_RENDER_ALL();
      return fused;
    }

    btnResetForm.addEventListener('click', () => {
      inpHoTen.value = '';
      inpCccd.value = '';
      inpCmndCu.value = '';
      inpNgaySinh.value = '';
      inpNgayCap.value = '';
      inpGhiChu.value = '';
      qrRawAddrEl.textContent = 'Chưa có dữ liệu QR';
      addrNoteEl.textContent = '';
      candBoxEl.innerHTML = '';
      clearFieldHighlights();
      setUnitSelection('TT', null);
      inpChiTietTT.value = '';
      inpChiTietCT.value = '';
      currentLearnKey = '';
      lastAutoCodeTT = '';
      currentFormSource = '';
      lastFrontData = null;
      lastBackData = null;
      setDbStatus('', 'Đã làm trống form.');
      syncSelectedCourse();
    });

    btnInsertDb.addEventListener('click', async () => {
      const course = getSelectedCourse();
      if (!course) {
        setDbStatus('err', 'Vui lòng chọn Khóa học trước khi lưu.');
        return;
      }
      const ngaySinhYmd = dmyToYmd(inpNgaySinh.value);
      const ngayCapYmd = dmyToYmd(inpNgayCap.value);
      if (!inpHoTen.value.trim() || !inpCccd.value.trim() || !ngaySinhYmd) {
        setDbStatus('err', 'Thiếu Họ tên, Số CCCD hoặc Ngày sinh (định dạng dd/MM/yyyy).');
        return;
      }
      if (!hidCodeTT.value || !hidCodeCT.value) {
        setDbStatus('err', 'Vui lòng chọn ĐVHC 2 cấp cho Nơi cư trú và Nơi ĐKKS.');
        return;
      }

      btnInsertDb.disabled = true;
      setDbStatus('busy', '⏳ Đang lưu hồ sơ vào GPLX_CDB_CSDT...');

      try {
        const payload = {
          maKH: course.MaKH,
          maHangGPLX: course.HangGPLX,
          hangDaoTao: course.HangDT,
          soHoSo: inpSoHoSo.value.trim(),
          hoVaTen: inpHoTen.value.trim().toUpperCase(),
          hoVaTenIn: inpHoTen.value.trim().toUpperCase(),
          ngaySinh: ngaySinhYmd,
          gioiTinh: selGioiTinh.value,
          maQuocTich: 'VNM',
          soCMT: inpCccd.value.trim(),
          soCmndCu: inpCmndCu.value.trim(),
          ngayCap: ngayCapYmd,
          noiCap: inpNoiCap.value || '00',
          maDVHC_TT: hidCodeTT.value,
          chiTiet_TT: inpChiTietTT.value.trim(),
          maDVHC_CT: chkSameAddr.checked ? hidCodeTT.value : hidCodeCT.value,
          chiTiet_CT: chkSameAddr.checked ? inpChiTietTT.value.trim() : inpChiTietCT.value.trim(),
          giayTo: course.GiayTo || '1,2,3,',
          ghiChu: inpGhiChu.value.trim()
        };

        const resp = await fetch('/api/db/insert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const res = await resp.json();
        if (!resp.ok || !res.ok) {
          setDbStatus('err', '✕ ' + (res.error || 'Lỗi lưu DB'));
          return;
        }

        if (currentLearnKey && hidCodeTT.value && hidCodeTT.value !== lastAutoCodeTT) {
          customMap[currentLearnKey] = hidCodeTT.value;
          fetch('/api/dvhc/learn', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: currentLearnKey, code: hidCodeTT.value })
          }).catch(() => {});
        }

        setDbStatus('ok', `✅ ${res.message} — Số HS tiếp theo: ${res.nextSoHoSo}`);
        if (res.nextSoHoSo) inpSoHoSo.value = res.nextSoHoSo;

        // Dam bao anh Mat Truoc & Mat Sau duoc luu/doi ten chuan tai D:\GPLX\ID_Img
        const finalTen = payload.hoVaTen;
        const finalCC = payload.soCMT;
        if (lastFrontCard) await syncCardFilenameOnServer(lastFrontCard, 'mat_truoc', finalTen, finalCC, true);
        if (lastBackCard && lastBackCard !== lastFrontCard) {
          await syncCardFilenameOnServer(lastBackCard, 'mat_sau', finalTen, finalCC, true);
        }

        currentFormSource = '';
        lastFrontCard = null;
        lastBackCard = null;
        lastFrontData = null;
        lastBackData = null;
        pendingLocalCard = null;
      } catch (err) {
        setDbStatus('err', '✕ Lỗi kết nối: ' + (err.message || err));
      } finally {
        btnInsertDb.disabled = false;
      }
    });

    btnToggleDb.addEventListener('click', () => {
      panel.classList.toggle('open');
    });

    if (btnOcrCurrent) {
      btnOcrCurrent.addEventListener('click', async () => {
        const targetCard = lastFrontCard || lastActiveCard;
        if (!targetCard) {
          setDbStatus('warn', 'Chưa có ảnh nào — hãy chọn/chụp ảnh CCCD trước.');
          return;
        }
        panel.classList.add('open');
        setDbStatus('busy', `⏳ Đang chạy OCR Tiếng Việt (Tesseract vie) trên "${targetCard.name}"...`);
        try {
          const ocrRes = await decodeFrontViaWindowsOcr(getReadCanvas(targetCard));
          if (ocrRes) {
            targetCard._rawFrontData = ocrRes;
            targetCard.qrData = ocrRes;
            lastFrontCard = targetCard;
            lastFrontData = ocrRes;
            const fused = await tryAutoFuseAndSync();
            if (!fused) {
              applyParsedToForm(ocrRes);
              if (window.CCCD_RENDER_ALL) window.CCCD_RENDER_ALL();
            }
          } else {
            setDbStatus('warn', `⚠️ OCR Tiếng Việt không tìm thấy thông tin mặt trước trên "${targetCard.name}".`);
          }
        } catch (err) {
          setDbStatus('err', '✕ Lỗi OCR Tiếng Việt: ' + (err.message || err));
        }
      });
    }

    if (btnFuseSides) {
      btnFuseSides.addEventListener('click', async () => {
        panel.classList.add('open');
        const allCards = typeof window.CCCD_GET_CARDS === 'function' ? window.CCCD_GET_CARDS() : [];
        let fCard = lastFrontCard;
        let bCard = lastBackCard;

        if ((!fCard || !allCards.includes(fCard)) && allCards.length) {
          fCard = [...allCards].reverse().find(c => !isBackCard(c)) || null;
        }
        if ((!bCard || !allCards.includes(bCard)) && allCards.length) {
          bCard = [...allCards].reverse().find(c => isBackCard(c) && c !== fCard) || null;
        }
        if (!fCard && allCards.length >= 2) fCard = allCards[allCards.length - 2];
        if (!bCard && allCards.length >= 2 && allCards[allCards.length - 1] !== fCard) bCard = allCards[allCards.length - 1];

        if (!fCard || !bCard || fCard === bCard) {
          setDbStatus('warn', '⚠️ Cần có đủ cả ảnh Mặt trước và Mặt sau trong danh sách để hợp nhất 2 mặt.');
          return;
        }

        btnFuseSides.disabled = true;
        setDbStatus('busy', `⏳ Đang đọc & đối chiếu 2 mặt ("${fCard.name}" + "${bCard.name}")...`);
        try {
          let fData = fCard._rawFrontData || (fCard.qrData && fCard.qrData.source !== 'mrz' && fCard.qrData.source !== 'fused' ? fCard.qrData : null);
          if (!fData) {
            const rawQr = await decodeQrFromCanvasTier1(getReadCanvas(fCard), false);
            fData = rawQr ? parseCccdQrString(rawQr, 'pc_qr') : await decodeFrontViaWindowsOcr(getReadCanvas(fCard));
            if (fData) fCard._rawFrontData = fData;
          }

          let bData = bCard._rawBackData || (bCard.qrData && bCard.qrData.source === 'mrz' ? bCard.qrData : null);
          if (!bData) {
            bData = await decodeBackCardComplete(bCard);
            if (bData) bCard._rawBackData = bData;
          }

          if (!fData && !bData) {
            setDbStatus('warn', '⚠️ Không đọc được dữ liệu từ cả 2 mặt ảnh.');
            return;
          }
          lastFrontCard = fCard;
          lastBackCard = bCard;
          lastFrontData = fData;
          lastBackData = bData;

          if (fData && bData) {
            const fused = fuseFrontAndBack(fData, bData);
            if (!areSamePerson(fData, bData)) {
              fused.fusionMeta.warnings.unshift('2 mặt có thể KHÔNG cùng 1 người — hãy kiểm tra kỹ ảnh trước khi Lưu!');
              fused.fusionMeta.conflictFields.push('soCmt');
            }
            fCard.qrData = fused;
            bCard.qrData = fused;
            applyParsedToForm(fused);
            if (fused.hoVaTen && fused.soCmt && areSamePerson(fData, bData)) {
              await persistDecodedCard(fCard, 'mat_truoc', fused.hoVaTen, fused.soCmt);
              await persistDecodedCard(bCard, 'mat_sau', fused.hoVaTen, fused.soCmt);
            }
            if (window.CCCD_RENDER_ALL) window.CCCD_RENDER_ALL();
          } else {
            applyParsedToForm(fData || bData);
          }
        } catch (err) {
          setDbStatus('err', '✕ Lỗi hợp nhất 2 mặt: ' + (err.message || err));
        } finally {
          btnFuseSides.disabled = false;
        }
      });
    }

    async function persistDecodedCard(card, side, hoVaTen, soCC) {
      if (!card) return;
      card.detectedSide = side;
      if (!card.serverName) {
        // Anh import tu PC: luu ngay ban da can chinh (outputCanvas) vao D:\GPLX\ID_Img
        await saveAlignedCanvasToServer(card, side, hoVaTen, soCC);
      } else if (hoVaTen && soCC) {
        // Luon dong bo neu ten tam HOAC ten vua duoc hop nhat chinh xac hon
        await syncCardFilenameOnServer(card, side, hoVaTen, soCC, false);
      } else {
        card.savedToIdImg = true;
      }

      // Neu truoc do co 1 anh import chua dinh danh (vd import mat sau truoc mat truoc) -> luu luon voi cung HoTen & SoCC
      if (pendingLocalCard && pendingLocalCard !== card && hoVaTen && soCC) {
        const otherSide = side === 'mat_truoc' ? 'mat_sau' : 'mat_truoc';
        const partner = pendingLocalCard;
        pendingLocalCard = null;
        if (otherSide === 'mat_sau') lastBackCard = partner;
        else lastFrontCard = partner;
        await saveAlignedCanvasToServer(partner, otherSide, hoVaTen, soCC);
      }
    }

    window.CCCD_QR_DB = {
      applyLiveQrFromPhone(evt) {
        if (!evt || !evt.qr) return null;
        const parsed = parseCccdQrString(evt.qr, 'phone_qr');
        if (!parsed) return null;
        lastFrontData = parsed;
        lastBackData = null;
        const dev = evt.device ? ` (${evt.device})` : '';
        applyParsedToForm(parsed, `⚡ Nhận Live QR từ ĐT${dev} & đã ghi qr_log.csv: ${parsed.hoVaTen} · CCCD ${parsed.soCmt}`);
        return parsed;
      },

      async tryDecodeCard(card, preDecodedQr = '') {
        lastActiveCard = card;
        const readCanvas = getReadCanvas(card);
        const looksBack = isBackCard(card);
        if (looksBack) lastBackCard = card;
        else lastFrontCard = card;

        // Tier 2: Pre-decoded QR straight from phone live camera
        if (preDecodedQr) {
          const parsedPhone = parseCccdQrString(preDecodedQr, 'phone_qr');
          if (parsedPhone) {
            card._rawFrontData = parsedPhone;
            card.qrData = parsedPhone;
            lastFrontData = parsedPhone;
            lastBackData = null;
            applyParsedToForm(parsedPhone);
            await persistDecodedCard(card, looksBack ? 'mat_sau' : 'mat_truoc', parsedPhone.hoVaTen, parsedPhone.soCmt);
            return parsedPhone;
          }
        }

        // Neu la mat sau ma form da co QR mat truoc hop le -> luu/doi ten mat sau nhanh
        if (looksBack && (currentFormSource === 'phone_qr' || currentFormSource === 'pc_qr')) {
          if (inpHoTen.value.trim() && inpCccd.value.trim()) {
            await persistDecodedCard(card, 'mat_sau', inpHoTen.value.trim(), inpCccd.value.trim());
          } else if (!card.serverName) {
            await saveAlignedCanvasToServer(card, 'mat_sau', '', '');
            pendingLocalCard = card;
          }
          return null;
        }

        // Tier 1: ZXing-WASM + Sharpen + Adaptive Threshold on PC (ho tro ca QR mat sau The Can cuoc 2024)
        const rawQr = (await decodeQrFromCanvasTier1(readCanvas, false))
          || (await decodeQrFromCanvasTier1(card.srcCanvas, true));
        if (rawQr) {
          const parsedPc = parseCccdQrString(rawQr, 'pc_qr');
          if (parsedPc) {
            card._rawFrontData = parsedPc;
            card.qrData = parsedPc;
            lastFrontData = parsedPc;
            lastBackData = null;
            applyParsedToForm(parsedPc);
            await persistDecodedCard(card, looksBack ? 'mat_sau' : 'mat_truoc', parsedPc.hoVaTen, parsedPc.soCmt);
            return parsedPc;
          }
        }

        // Tier 3 + Back OCR: Mat sau khi chua co QR (hoac mat truoc dang la win_ocr -> TU DONG HOP NHAT 2 MAT!)
        if (looksBack) {
          try {
            setDbStatus('busy', lastFrontData
              ? '⏳ Đang đọc MRZ + Ngày cấp mặt sau để hợp nhất 2 mặt...'
              : '⏳ Đang đọc dự phòng 3 dòng MRZ + Ngày cấp mặt sau...');
            const backData = await decodeBackCardComplete(card);
            if (backData && (backData.soCmt || backData.ngayCap || backData.diaChiGoc)) {
              card._rawBackData = backData;
              card.qrData = backData;
              lastBackData = backData;

              // Thu tu dong hop nhat voi Mat truoc (OCR) neu cung 1 nguoi
              const fused = await tryAutoFuseAndSync();
              if (fused) return fused;

              // Neu la khach moi hoac chua co mat truoc -> dien truc tiep tu MRZ
              lastFrontData = null;
              applyParsedToForm(backData);
              await persistDecodedCard(card, 'mat_sau', backData.hoVaTen, backData.soCmt);
              return backData;
            }
          } catch (e) {
            console.warn('MRZ/BackOCR auto err:', e);
          }
          if (!card.serverName) {
            await saveAlignedCanvasToServer(card, 'mat_sau', inpHoTen.value.trim(), inpCccd.value.trim());
            if (!inpHoTen.value.trim() || !inpCccd.value.trim()) pendingLocalCard = card;
          }
          return null;
        }

        // Tier 4A: Auto Tesseract Vietnamese OCR fallback for front-side / pre-saved photos when QR cannot be read
        try {
          setDbStatus('busy', '⏳ Không đọc được QR — đang chạy OCR Tiếng Việt (Tesseract vie)...');
          const ocrRes = await decodeFrontViaWindowsOcr(readCanvas);
          if (ocrRes && (ocrRes.soCmt || ocrRes.hoVaTen)) {
            card._rawFrontData = ocrRes;
            card.qrData = ocrRes;
            lastFrontData = ocrRes;

            // Neu truoc do da chup/import Mat sau (MRZ) cua cung nguoi -> TU DONG HOP NHAT 2 MAT!
            const fused = await tryAutoFuseAndSync();
            if (fused) return fused;

            // Neu la khach moi -> xoa du lieu mat sau cu tranh ghep nham
            lastBackData = null;
            applyParsedToForm(ocrRes);
            await persistDecodedCard(card, 'mat_truoc', ocrRes.hoVaTen, ocrRes.soCmt);
            return ocrRes;
          }
        } catch (e) {
          console.warn('WinOCR auto err:', e);
        }

        // Neu anh import khong co ten "mat_sau" & YOLO khong xac dinh nhung OCR mat truoc khong thay -> thu MRZ
        if (!card.yoloSide) {
          try {
            const backFallback = await decodeBackCardComplete(card);
            if (backFallback && backFallback.soCmt) {
              card.detectedSide = 'mat_sau';
              card._rawBackData = backFallback;
              card.qrData = backFallback;
              lastBackCard = card;
              lastBackData = backFallback;
              const fused = await tryAutoFuseAndSync();
              if (fused) return fused;
              applyParsedToForm(backFallback);
              await persistDecodedCard(card, 'mat_sau', backFallback.hoVaTen, backFallback.soCmt);
              return backFallback;
            }
          } catch {}
        }

        if (!card.serverName) {
          if (inpHoTen.value.trim() && inpCccd.value.trim() && lastFrontCard && lastFrontCard !== card) {
            lastBackCard = card;
            await saveAlignedCanvasToServer(card, 'mat_sau', inpHoTen.value.trim(), inpCccd.value.trim());
          } else {
            await saveAlignedCanvasToServer(card, detectCardSide(card), inpHoTen.value.trim(), inpCccd.value.trim());
            pendingLocalCard = card;
          }
        }
        return null;
      },

      async onCardAligned(card) {
        if (!card || !card.outputCanvas) return;
        lastActiveCard = card;
        const readCanvas = getReadCanvas(card);
        // Neu chua co thong tin QR/OCR (co the do truoc do cat chua chuan) -> thu doc lai QR
        if (!card.qrData && !isBackCard(card)) {
          const rawQr = await decodeQrFromCanvasTier1(readCanvas, false);
          if (rawQr) {
            const parsed = parseCccdQrString(rawQr, 'pc_qr');
            if (parsed) {
              card._rawFrontData = parsed;
              card.qrData = parsed;
              lastFrontData = parsed;
              applyParsedToForm(parsed);
            }
          }
        }
        const side = detectCardSide(card);
        const hoTen = card.qrData?.hoVaTen || inpHoTen.value.trim();
        const soCC = card.qrData?.soCmt || inpCccd.value.trim();
        await saveAlignedCanvasToServer(card, side, hoTen, soCC);
      },

      async fillFromCard(card) {
        if (!card) return;
        lastActiveCard = card;
        const readCanvas = getReadCanvas(card);
        const looksBack = isBackCard(card);
        if (looksBack) lastBackCard = card;
        else lastFrontCard = card;

        if (card.qrData) {
          applyParsedToForm(card.qrData);
          return;
        }
        panel.classList.add('open');
        setDbStatus('busy', `⏳ Đang quét QR / OCR / MRZ trên "${card.name}"...`);

        // 1. Tier 1 QR
        const rawQr = (await decodeQrFromCanvasTier1(readCanvas, false))
          || (await decodeQrFromCanvasTier1(card.srcCanvas, true));
        if (rawQr) {
          const parsed = parseCccdQrString(rawQr, 'pc_qr');
          if (parsed) {
            card._rawFrontData = parsed;
            card.qrData = parsed;
            lastFrontData = parsed;
            applyParsedToForm(parsed);
            return;
          }
        }

        // 2. If not back side, try Tier 4A Windows OCR first
        if (!looksBack) {
          try {
            setDbStatus('busy', `⏳ Đang đọc OCR Tiếng Việt (Tesseract vie) trên "${card.name}"...`);
            const ocrRes = await decodeFrontViaWindowsOcr(readCanvas);
            if (ocrRes && (ocrRes.soCmt || ocrRes.hoVaTen)) {
              card._rawFrontData = ocrRes;
              card.qrData = ocrRes;
              lastFrontData = ocrRes;
              const fused = await tryAutoFuseAndSync();
              if (fused) return;
              applyParsedToForm(ocrRes);
              return;
            }
          } catch (e) {
            console.warn('WinOCR manual err:', e);
          }
        }

        // 3. Try Tier 3 MRZ + Back OCR
        try {
          setDbStatus('busy', `⏳ Đang thử đọc 3 dòng MRZ + Ngày cấp trên "${card.name}"...`);
          const backData = await decodeBackCardComplete(card);
          if (backData && (backData.soCmt || backData.ngayCap)) {
            card._rawBackData = backData;
            card.qrData = backData;
            lastBackData = backData;
            const fused = await tryAutoFuseAndSync();
            if (fused) return;
            applyParsedToForm(backData);
            return;
          }
        } catch (e) {
          console.warn('MRZ manual err:', e);
        }

        // 4. Final fallback: Windows OCR even if classified as back
        if (looksBack) {
          try {
            const ocrRes = await decodeFrontViaWindowsOcr(readCanvas);
            if (ocrRes && (ocrRes.soCmt || ocrRes.hoVaTen)) {
              card._rawFrontData = ocrRes;
              card.qrData = ocrRes;
              lastFrontData = ocrRes;
              applyParsedToForm(ocrRes);
              return;
            }
          } catch {}
        }

        setDbStatus('warn', `⚠️ Không đọc được QR, OCR hay MRZ trên ảnh "${card.name}".`);
      },

      decodeFrontViaWindowsOcr,
      decodeBackViaWindowsOcr,
      decodeMrzFromCanvas,
      decodeQrFromCanvasTier1,
      fuseFrontAndBack,
      fuseVietnameseName,
      cleanMrzNameLine,
      resolveAddressTo2Tier
    };

    loadDvhcData();
    loadOcrStatus();
    loadCourses();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDbModule);
  } else {
    initDbModule();
  }
})();
