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

  // ==================== TIER 3: OFFLINE TD1 MRZ READER (BACK OF CCCD) ====================
  let tessWorkerPromise = null;

  async function getMrzWorker() {
    if (tessWorkerPromise) return tessWorkerPromise;
    if (!window.Tesseract?.createWorker) {
      throw new Error('Thư viện Tesseract.js chưa được tải.');
    }
    tessWorkerPromise = (async () => {
      const worker = await window.Tesseract.createWorker('eng', 1, {
        workerPath: '/lib/tess/worker.min.js',
        corePath: '/lib/tess',
        langPath: '/lib/tess',
        cacheMethod: 'none'
      });
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<',
        tessedit_pageseg_mode: '6',
        preserve_interword_spaces: '0'
      });
      return worker;
    })();
    return tessWorkerPromise;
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
    const gioiTinh = (sexChar === 'F') ? 'F' : 'M';

    // Line 3: SURNAME<<GIVEN<NAMES<<<<
    const nameClean = fixLetters(l3).replace(/<+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!soCmt && !ngaySinh) return null;

    return {
      source: 'mrz',
      raw: `${l1}\n${l2}\n${l3}`,
      soCmt,
      soCmndCu: '',
      hoVaTen: nameClean,
      ngaySinh,
      gioiTinh,
      diaChiGoc: '',
      ngayCap: '',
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

      // Ho va ten
      if (!hoVaTen && (norm.includes('ho va ten') || norm.includes('full name') || /h[o0q]\s*v[aà]\s*t[eê]n/i.test(line))) {
        const inline = stripLabelPrefix(line, /^.*?(?:full\s*name|h[oọ0q]\s*v[aà]\s*t[eêé]n)[\s:.\/\-]*/i);
        if (inline && inline.length >= 4 && !/^\d+$/.test(inline)) {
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

      // Noi thuong tru / Noi cu tru
      if (norm.includes('noi thuong tru') || norm.includes('place of residence') || norm.includes('place of') && norm.includes('residen') || norm.includes('noi cu tru')) {
        collectingAddr = true;
        let rest = stripLabelPrefix(line, /^.*?(?:place\s*of\s*[a-z]*residen[a-z]*|n[oơ0]i\s*th[uưw][oơ0]ng\s*tr[uúü]|n[oơ0]i\s*c[uư]\s*tr[uú])[\s:.,\-!|'`]*/i);
        rest = rest.replace(/\d{2}\/\d{2}\/\d{4}/g, '').trim();
        if (rest && rest.length >= 2) diaChiParts.push(rest);
        continue;
      }

      if (collectingAddr) {
        // Bo qua nhan "Co gia tri den / Date of expiry" o goc duoi ben trai
        if (norm.includes('gia tri den') || norm.includes('date of expiry') || /^\d{2}\/\d{2}\/\d{4}$/.test(line)) {
          continue;
        }
        const cleaned = line.replace(/\b\d{2}\/\d{2}\/\d{4}\b/g, '').trim();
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

  async function decodeFrontViaWindowsOcr(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    const resp = await fetch('/api/ocr/front', {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || 'Lỗi Windows OCR');
    }
    return parseFrontOcrLines(data.lines || [], data.hasVietnamese);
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

  function findProvinceCode(part) {
    if (!dvhcData || !part) return '';
    const n = normalizeVi(part);
    const core = stripAdminPrefix(n);
    return dvhcData.provinceAlias[core] || dvhcData.provinceAlias[n] || '';
  }

  function matchCommuneCandidates(provCode, communeRaw, distRaw) {
    if (!dvhcData || !provCode || !communeRaw) return [];
    const cFull = normalizeRomanTail(normalizeVi(communeRaw));
    const cCore = normalizeRomanTail(stripAdminPrefix(cFull));
    const dCore = distRaw ? stripAdminPrefix(normalizeVi(distRaw)) : '';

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
      }

      if (s > 0) {
        if (m.d) {
          if (dCore && (m.d === dCore || dCore.includes(m.d) || m.d.includes(dCore))) {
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
    const btnInsertDb = document.getElementById('btnInsertDb');
    const btnResetForm = document.getElementById('btnResetDbForm');
    let lastActiveCard = null;
    let lastFrontCard = null;
    let lastBackCard = null;
    let pendingLocalCard = null;

    function isTempServerName(n) {
      return /^\d{8}_\d{6}_/.test(n || '');
    }

    function detectCardSide(card) {
      if (card.detectedSide) return card.detectedSide;
      if (card.qrData?.source === 'mrz') return 'mat_sau';
      if (card.qrData?.source === 'phone_qr' || card.qrData?.source === 'pc_qr' || card.qrData?.source === 'win_ocr') return 'mat_truoc';
      if (/mat[_ ]sau|back/i.test(card.name || '')) return 'mat_sau';
      if (/mat[_ ]truoc|front/i.test(card.name || '')) return 'mat_truoc';
      return (lastFrontCard && lastFrontCard !== card) ? 'mat_sau' : 'mat_truoc';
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
      try {
        const r = await fetch('/api/ocr/status', { cache: 'no-store' });
        const d = await r.json();
        if (r.ok && d.ok) {
          winOcrStatus = d;
          if (ocrBadgeEl) {
            if (d.hasVietnamese) {
              ocrBadgeEl.className = 'badge qr-ok';
              ocrBadgeEl.textContent = `OCR TV (${d.activeLang}) ✓`;
              ocrBadgeEl.title = 'Windows OCR Tiếng Việt đã sẵn sàng';
            } else {
              ocrBadgeEl.className = 'badge rotated';
              ocrBadgeEl.textContent = `OCR: ${d.activeLang || 'chưa có TV'}`;
              ocrBadgeEl.title = 'Chạy Cai_Windows_OCR_TiengViet.bat (Run as administrator) để bật OCR Tiếng Việt có dấu';
            }
          }
        }
      } catch {}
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

      inpHoTen.value = dataObj.hoVaTen || '';
      inpCccd.value = dataObj.soCmt || '';
      inpCmndCu.value = dataObj.soCmndCu || '';
      inpNgaySinh.value = dataObj.ngaySinh || '';
      selGioiTinh.value = dataObj.gioiTinh || 'M';
      inpNgayCap.value = dataObj.ngayCap || '';
      inpNoiCap.value = '00';

      if (dataObj.source === 'mrz') {
        qrRawAddrEl.textContent = '(Đọc từ 3 dòng MRZ mặt sau — không chứa địa chỉ & ngày cấp)';
        addrNoteEl.textContent = 'Gõ tìm ĐVHC 2 cấp bên dưới và thêm dấu tiếng Việt cho Họ tên';
        addrNoteEl.className = 'addr-note warn';
        candBoxEl.innerHTML = '';
        setUnitSelection('TT', null);
        inpChiTietTT.value = '';
        inpChiTietCT.value = '';
        currentLearnKey = '';
        lastAutoCodeTT = '';
        setDbStatus('warn', `⚠️ Đọc từ MRZ mặt sau (${dataObj.soCmt}) — hãy bổ sung dấu Họ tên, Ngày cấp & ĐVHC 2 cấp!`);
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

      if (dataObj.source === 'win_ocr') {
        const warnTxt = dataObj.hasVietnamese
          ? `⚠️ Đọc bằng Windows OCR Tiếng Việt (${dataObj.soCmt || 'chưa rõ số'}) — hãy kiểm tra lại thông tin & Ngày cấp trước khi Lưu!`
          : `⚠️ Đọc bằng Windows OCR (${winOcrStatus.activeLang || 'en-US'}, chưa có dấu TV) — chạy Cai_Windows_OCR_TiengViet.bat (Admin) để đọc đủ dấu!`;
        setDbStatus('warn', warnTxt);
        checkDuplicateCccd();
        return;
      }

      const srcLabel = dataObj.source === 'phone_qr' ? 'QR trực tiếp từ ĐT ⚡' : 'QR (ZXing-WASM)';
      setDbStatus('ok', customOkText || `✅ Đã đọc ${srcLabel}: ${dataObj.hoVaTen} · CCCD ${dataObj.soCmt}`);
      checkDuplicateCccd();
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
      setUnitSelection('TT', null);
      inpChiTietTT.value = '';
      inpChiTietCT.value = '';
      currentLearnKey = '';
      lastAutoCodeTT = '';
      currentFormSource = '';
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
        setDbStatus('busy', `⏳ Đang chạy Windows OCR trên "${targetCard.name}"...`);
        try {
          const ocrRes = await decodeFrontViaWindowsOcr(targetCard.outputCanvas);
          if (ocrRes) {
            targetCard.qrData = ocrRes;
            applyParsedToForm(ocrRes);
            if (window.CCCD_RENDER_ALL) window.CCCD_RENDER_ALL();
          } else {
            setDbStatus('warn', `⚠️ Windows OCR không tìm thấy thông tin mặt trước trên "${targetCard.name}".`);
          }
        } catch (err) {
          setDbStatus('err', '✕ Lỗi Windows OCR: ' + (err.message || err));
        }
      });
    }

    async function persistDecodedCard(card, side, hoVaTen, soCC) {
      if (!card) return;
      card.detectedSide = side;
      if (!card.serverName) {
        // Anh import tu PC: luu ngay ban da can chinh (outputCanvas) vao D:\GPLX\ID_Img
        await saveAlignedCanvasToServer(card, side, hoVaTen, soCC);
      } else if (isTempServerName(card.serverName) && hoVaTen && soCC) {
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
        const dev = evt.device ? ` (${evt.device})` : '';
        applyParsedToForm(parsed, `⚡ Nhận Live QR từ ĐT${dev} & đã ghi qr_log.csv: ${parsed.hoVaTen} · CCCD ${parsed.soCmt}`);
        return parsed;
      },

      async tryDecodeCard(card, preDecodedQr = '') {
        lastActiveCard = card;
        const looksBack = /mat[_ ]sau|back/i.test(card.name || '');
        if (looksBack) lastBackCard = card;
        else lastFrontCard = card;

        // Tier 2: Pre-decoded QR straight from phone live camera
        if (preDecodedQr) {
          const parsedPhone = parseCccdQrString(preDecodedQr, 'phone_qr');
          if (parsedPhone) {
            card.qrData = parsedPhone;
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

        // Tier 1: ZXing-WASM + Sharpen + Adaptive Threshold on PC
        const rawQr = (await decodeQrFromCanvasTier1(card.outputCanvas, false))
          || (await decodeQrFromCanvasTier1(card.srcCanvas, true));
        if (rawQr) {
          const parsedPc = parseCccdQrString(rawQr, 'pc_qr');
          if (parsedPc) {
            card.qrData = parsedPc;
            applyParsedToForm(parsedPc);
            await persistDecodedCard(card, looksBack ? 'mat_sau' : 'mat_truoc', parsedPc.hoVaTen, parsedPc.soCmt);
            return parsedPc;
          }
        }

        // Tier 3: Auto MRZ fallback on back-side cards when form has no QR
        if (looksBack) {
          try {
            setDbStatus('busy', '⏳ Đang đọc dự phòng 3 dòng MRZ mặt sau...');
            const mrz = await decodeMrzFromCanvas(card.outputCanvas);
            if (mrz && mrz.soCmt) {
              card.qrData = mrz;
              applyParsedToForm(mrz);
              await persistDecodedCard(card, 'mat_sau', mrz.hoVaTen, mrz.soCmt);
              return mrz;
            }
          } catch (e) {
            console.warn('MRZ auto err:', e);
          }
          if (!card.serverName) {
            await saveAlignedCanvasToServer(card, 'mat_sau', inpHoTen.value.trim(), inpCccd.value.trim());
            if (!inpHoTen.value.trim() || !inpCccd.value.trim()) pendingLocalCard = card;
          }
          return null;
        }

        // Tier 4A: Auto Windows OCR fallback for front-side / pre-saved photos when QR cannot be read
        try {
          setDbStatus('busy', `⏳ Không đọc được QR — đang chạy Windows OCR (${winOcrStatus.activeLang || 'auto'})...`);
          const ocrRes = await decodeFrontViaWindowsOcr(card.outputCanvas);
          if (ocrRes && (ocrRes.soCmt || ocrRes.hoVaTen)) {
            card.qrData = ocrRes;
            applyParsedToForm(ocrRes);
            await persistDecodedCard(card, 'mat_truoc', ocrRes.hoVaTen, ocrRes.soCmt);
            return ocrRes;
          }
        } catch (e) {
          console.warn('WinOCR auto err:', e);
        }

        // Neu la anh import tu PC khong co ten "mat_sau" (vd IMG_3348.JPG) ma khong co QR/OCR mat truoc -> thu MRZ xem co phai mat sau khong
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
        // Neu chua co thong tin QR/OCR (co the do truoc do cat chua chuan) -> thu doc lai QR/OCR
        if (!card.qrData && !/mat[_ ]sau|back/i.test(card.name || '')) {
          const rawQr = await decodeQrFromCanvasTier1(card.outputCanvas, false);
          if (rawQr) {
            const parsed = parseCccdQrString(rawQr, 'pc_qr');
            if (parsed) {
              card.qrData = parsed;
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
        if (/mat[_ ]sau|back/i.test(card.name || '')) lastBackCard = card;
        else lastFrontCard = card;
        if (card.qrData) {
          applyParsedToForm(card.qrData);
          return;
        }
        panel.classList.add('open');
        setDbStatus('busy', `⏳ Đang quét QR / OCR / MRZ trên "${card.name}"...`);

        // 1. Tier 1 QR
        const rawQr = (await decodeQrFromCanvasTier1(card.outputCanvas, false))
          || (await decodeQrFromCanvasTier1(card.srcCanvas, true));
        if (rawQr) {
          const parsed = parseCccdQrString(rawQr, 'pc_qr');
          if (parsed) {
            card.qrData = parsed;
            applyParsedToForm(parsed);
            return;
          }
        }

        const looksBack = /mat_sau|back/i.test(card.name || '');

        // 2. If not back side, try Tier 4A Windows OCR first
        if (!looksBack) {
          try {
            setDbStatus('busy', `⏳ Đang đọc Windows OCR trên "${card.name}"...`);
            const ocrRes = await decodeFrontViaWindowsOcr(card.outputCanvas);
            if (ocrRes && (ocrRes.soCmt || ocrRes.hoVaTen)) {
              card.qrData = ocrRes;
              applyParsedToForm(ocrRes);
              return;
            }
          } catch (e) {
            console.warn('WinOCR manual err:', e);
          }
        }

        // 3. Try Tier 3 MRZ
        try {
          setDbStatus('busy', `⏳ Đang thử đọc 3 dòng MRZ trên "${card.name}"...`);
          const mrz = await decodeMrzFromCanvas(card.outputCanvas);
          if (mrz && mrz.soCmt) {
            card.qrData = mrz;
            applyParsedToForm(mrz);
            return;
          }
        } catch (e) {
          console.warn('MRZ manual err:', e);
        }

        // 4. Final fallback: Windows OCR even if filename had 'mat_sau'
        if (looksBack) {
          try {
            const ocrRes = await decodeFrontViaWindowsOcr(card.outputCanvas);
            if (ocrRes && (ocrRes.soCmt || ocrRes.hoVaTen)) {
              card.qrData = ocrRes;
              applyParsedToForm(ocrRes);
              return;
            }
          } catch {}
        }

        setDbStatus('warn', `⚠️ Không đọc được QR, OCR hay MRZ trên ảnh "${card.name}".`);
      },

      decodeFrontViaWindowsOcr,
      decodeMrzFromCanvas,
      decodeQrFromCanvasTier1,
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
