/* Offline YOLO11n-pose ONNX 4-corner & side detector for Vietnamese CCCD (onnxruntime-web WASM) */
(() => {
  'use strict';

  const MODEL_URL = '/lib/yolo/cccd_corner.onnx';
  const WASM_DIR = '/lib/ort/';
  const INPUT_SIZE = 640;
  const PAD_VALUE = 114;
  const DEFAULT_CONF = 0.45;
  const DEFAULT_IOU = 0.45;

  let sessionPromise = null;
  let sessionInstance = null;
  let statusState = { state: 'idle', message: 'Chưa khởi tạo' };
  const statusListeners = new Set();
  let runChain = Promise.resolve();

  function setStatus(state, message) {
    statusState = { state, message };
    statusListeners.forEach(fn => {
      try { fn(statusState); } catch {}
    });
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function quadArea(q) {
    let a = 0;
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      a += q[i].x * q[j].y - q[j].x * q[i].y;
    }
    return Math.abs(a) * 0.5;
  }

  function isConvexQuad(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cross) < 1e-2) return false;
      const s = cross > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (s !== sign) return false;
    }
    return true;
  }

  function boxIoU(a, b) {
    const ix1 = Math.max(a.x1, b.x1);
    const iy1 = Math.max(a.y1, b.y1);
    const ix2 = Math.min(a.x2, b.x2);
    const iy2 = Math.min(a.y2, b.y2);
    const iw = Math.max(0, ix2 - ix1);
    const ih = Math.max(0, iy2 - iy1);
    const inter = iw * ih;
    if (inter <= 0) return 0;
    const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
    const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
    return inter / Math.max(1e-6, areaA + areaB - inter);
  }

  async function ensureSession() {
    if (sessionInstance) return sessionInstance;
    if (sessionPromise) return sessionPromise;

    sessionPromise = (async () => {
      if (!window.ort || !window.ort.InferenceSession) {
        setStatus('error', 'Thiếu onnxruntime-web');
        throw new Error('onnxruntime-web (window.ort) chưa được tải');
      }

      setStatus('loading', 'Đang nạp YOLO ONNX...');
      try {
        window.ort.env.wasm.wasmPaths = WASM_DIR;
        window.ort.env.wasm.numThreads = 1;
        window.ort.env.wasm.proxy = false;
        window.ort.env.logLevel = 'error';

        const t0 = performance.now();
        const session = await window.ort.InferenceSession.create(MODEL_URL, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        });
        sessionInstance = session;
        const ms = Math.round(performance.now() - t0);
        setStatus('ready', `YOLO ONNX ✓ (${ms}ms)`);
        return session;
      } catch (err) {
        sessionPromise = null;
        setStatus('error', 'Lỗi nạp YOLO (dùng Heuristic)');
        console.warn('[YOLO] Không nạp được ONNX session:', err);
        throw err;
      }
    })();

    return sessionPromise;
  }

  // Reusable letterbox canvas & buffer to minimize GC allocations
  let lbCanvas = null;
  let lbCtx = null;
  let inputBuffer = null;

  function letterboxCanvasToTensor(srcCanvas) {
    const W = srcCanvas.width;
    const H = srcCanvas.height;
    const ratio = Math.min(INPUT_SIZE / W, INPUT_SIZE / H);
    const rw = Math.max(1, Math.round(W * ratio));
    const rh = Math.max(1, Math.round(H * ratio));
    const left = Math.round((INPUT_SIZE - rw) / 2 - 0.1);
    const top = Math.round((INPUT_SIZE - rh) / 2 - 0.1);

    if (!lbCanvas) {
      lbCanvas = document.createElement('canvas');
      lbCanvas.width = INPUT_SIZE;
      lbCanvas.height = INPUT_SIZE;
      lbCtx = lbCanvas.getContext('2d', { willReadFrequently: true });
      inputBuffer = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
    }

    lbCtx.fillStyle = `rgb(${PAD_VALUE},${PAD_VALUE},${PAD_VALUE})`;
    lbCtx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
    lbCtx.imageSmoothingEnabled = true;
    lbCtx.drawImage(srcCanvas, 0, 0, W, H, left, top, rw, rh);

    const rgba = lbCtx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
    const plane = INPUT_SIZE * INPUT_SIZE;
    const inv255 = 1.0 / 255.0;
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      inputBuffer[i] = rgba[p] * inv255;
      inputBuffer[plane + i] = rgba[p + 1] * inv255;
      inputBuffer[plane * 2 + i] = rgba[p + 2] * inv255;
    }

    const tensor = new window.ort.Tensor('float32', inputBuffer, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    return { tensor, left, top, ratio };
  }

  async function detectInternal(srcCanvas, options = {}) {
    if (!srcCanvas || !srcCanvas.width || !srcCanvas.height) return null;
    const confThresh = options.confThresh ?? DEFAULT_CONF;
    const iouThresh = options.iouThresh ?? DEFAULT_IOU;

    const session = await ensureSession();
    const t0 = performance.now();
    const { tensor, left, top, ratio } = letterboxCanvasToTensor(srcCanvas);
    const inputName = session.inputNames?.[0] || 'images';
    const outputs = await session.run({ [inputName]: tensor });
    const outputName = session.outputNames?.[0] || 'output0';
    const outTensor = outputs[outputName];
    if (!outTensor || !outTensor.data || !outTensor.dims) return null;

    // Expected dims: [1, 18, 8400] (channels-first)
    const dims = outTensor.dims;
    const data = outTensor.data;
    const isChannelsFirst = dims.length === 3 && dims[1] <= 64 && dims[2] > dims[1];
    const numAnchors = isChannelsFirst ? dims[2] : dims[1];
    const numCh = isChannelsFirst ? dims[1] : dims[2];
    if (numCh < 18 || numAnchors < 1) return null;

    const getVal = isChannelsFirst
      ? (ch, idx) => data[ch * numAnchors + idx]
      : (ch, idx) => data[idx * numCh + ch];

    const cands = [];
    for (let i = 0; i < numAnchors; i++) {
      const sFront = getVal(4, i);
      const sBack = getVal(5, i);
      const score = sFront >= sBack ? sFront : sBack;
      if (score < confThresh) continue;
      const cx = getVal(0, i);
      const cy = getVal(1, i);
      const bw = getVal(2, i);
      const bh = getVal(3, i);
      cands.push({
        idx: i,
        score,
        cls: sFront >= sBack ? 0 : 1,
        x1: cx - bw * 0.5,
        y1: cy - bh * 0.5,
        x2: cx + bw * 0.5,
        y2: cy + bh * 0.5
      });
    }

    if (!cands.length) return null;
    cands.sort((a, b) => b.score - a.score);

    // Greedy NMS
    const kept = [];
    for (const c of cands) {
      let suppressed = false;
      for (const k of kept) {
        if (boxIoU(c, k) > iouThresh) {
          suppressed = true;
          break;
        }
      }
      if (!suppressed) {
        kept.push(c);
        if (kept.length >= 3) break;
      }
    }

    const W = srcCanvas.width;
    const H = srcCanvas.height;
    const totalArea = W * H;

    for (const best of kept) {
      // Keypoints in semantic clockwise order: 0:TL, 1:TR, 2:BR, 3:BL
      const rawCorners = [];
      const cornerConfs = [];
      for (let k = 0; k < 4; k++) {
        const kx = (getVal(6 + k * 3, best.idx) - left) / ratio;
        const ky = (getVal(6 + k * 3 + 1, best.idx) - top) / ratio;
        const kc = getVal(6 + k * 3 + 2, best.idx);
        rawCorners.push({
          x: clamp(Math.round(kx), 0, W),
          y: clamp(Math.round(ky), 0, H)
        });
        cornerConfs.push(kc);
      }

      if (!isConvexQuad(rawCorners)) continue;

      const qArea = quadArea(rawCorners);
      const areaRatio = qArea / Math.max(1, totalArea);
      if (areaRatio < 0.03) continue;

      const wAvg = (dist(rawCorners[0], rawCorners[1]) + dist(rawCorners[3], rawCorners[2])) * 0.5;
      const hAvg = (dist(rawCorners[0], rawCorners[3]) + dist(rawCorners[1], rawCorners[2])) * 0.5;
      const ar = Math.max(wAvg, hAvg) / Math.max(1, Math.min(wAvg, hAvg));
      if (ar < 1.10 || ar > 2.40) continue;

      // Check whether corners already sit right on the 4 image corners in upright orientation
      const tolX = Math.max(8, W * 0.025);
      const tolY = Math.max(8, H * 0.025);
      const isUprightFullFrame =
        rawCorners[0].x <= tolX && rawCorners[0].y <= tolY &&
        Math.abs(rawCorners[1].x - W) <= tolX && rawCorners[1].y <= tolY &&
        Math.abs(rawCorners[2].x - W) <= tolX && Math.abs(rawCorners[2].y - H) <= tolY &&
        rawCorners[3].x <= tolX && Math.abs(rawCorners[3].y - H) <= tolY;

      const elapsedMs = Math.round(performance.now() - t0);
      return {
        corners: isUprightFullFrame
          ? [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }]
          : rawCorners,
        alreadyCropped: isUprightFullFrame,
        semanticOrder: true,
        side: best.cls === 0 ? 'mat_truoc' : 'mat_sau',
        sideRaw: best.cls === 0 ? 'cccd_front' : 'cccd_back',
        confidence: best.score,
        cornerConfs,
        areaRatio,
        aspectRatio: ar,
        engine: 'yolo',
        elapsedMs
      };
    }

    return null;
  }

  // Serialize inference calls so ONNX WASM session never overlaps
  function detectCardCornersYolo(srcCanvas, options = {}) {
    const job = runChain.then(() => detectInternal(srcCanvas, options));
    runChain = job.catch(() => {});
    return job;
  }

  window.CCCD_YOLO = {
    detect: detectCardCornersYolo,
    warmUp: () => ensureSession().catch(() => null),
    getStatus: () => statusState,
    onStatusChange: (fn) => {
      if (typeof fn === 'function') {
        statusListeners.add(fn);
        try { fn(statusState); } catch {}
      }
    }
  };
})();
