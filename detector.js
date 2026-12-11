// Open-vocabulary object detection in the browser (transformers.js). The model is downloaded once from the
// Hugging Face hub and cached by the browser; video frames never leave the machine.
// transformers.js 4.x cannot create sessions for these OWL exports (missing Cast/Where kernels), so stay on 3.x.
const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1'

// fp16 exports return garbage on WebGPU (every score 1.0), so WebGPU always runs fp32 and WASM runs q8.
export const MODELS = {
  'Xenova/owlv2-base-patch16-ensemble': {
    name: 'Accurate (OWLv2)',
    devices: ['webgpu', 'wasm'],
    threshold: 0.08,
    note: 'about 5 s per frame on a GPU (590 MB one-time download), 30 s without one (150 MB)'
  },
  'Xenova/owlvit-base-patch32': {
    name: 'Fast (OWL-ViT)',
    devices: ['wasm'],
    threshold: 0.05,
    note: 'about 2 s per frame (150 MB one-time download); misses small objects'
  }
}
const DTYPE = { webgpu: 'fp32', wasm: 'q8' }

const cache = new Map()

// device: 'auto' (the model's preferred order, WebGPU only where available), 'webgpu' or 'wasm'.
export function loadDetector (model, { device = 'auto', onProgress = () => {} } = {}) {
  const preferred = MODELS[model]?.devices ?? ['wasm']
  let order = device === 'auto' ? preferred : [device, 'wasm']
  order = [...new Set(order)].filter((d) => d !== 'webgpu' || navigator.gpu)
  const key = `${model}|${order.join(',')}`
  if (cache.has(key)) return cache.get(key)
  const promise = (async () => {
    const { pipeline, env, RawImage } = await import(TRANSFORMERS_URL)
    env.allowLocalModels = false
    let lastError
    for (const d of order) {
      const files = new Map()
      const progress_callback = (p) => {
        if (p.status !== 'progress' || !p.total) return
        files.set(p.file, [p.loaded, p.total])
        let loaded = 0
        let total = 0
        for (const [l, t] of files.values()) { loaded += l; total += t }
        onProgress(loaded / total, total, d)
      }
      try {
        const pipe = await pipeline('zero-shot-object-detection', model, { device: d, dtype: DTYPE[d], progress_callback })
        return { pipe, RawImage, device: d, model }
      } catch (e) {
        console.warn(`Detector ${model} on ${d} failed`, e)
        lastError = e
      }
    }
    throw lastError ?? new Error('No detector backend is available.')
  })()
  cache.set(key, promise)
  promise.catch(() => cache.delete(key))
  return promise
}

const iou = (a, b) => {
  const x1 = Math.max(a.xmin, b.xmin)
  const y1 = Math.max(a.ymin, b.ymin)
  const x2 = Math.min(a.xmax, b.xmax)
  const y2 = Math.min(a.ymax, b.ymax)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const area = (r) => (r.xmax - r.xmin) * (r.ymax - r.ymin)
  return inter / (area(a) + area(b) - inter || 1)
}

// Returns [{ label, score, box: { xmin, ymin, xmax, ymax } }] in canvas pixels, best first, overlapping
// boxes merged (the best label wins) and boxes covering most of the frame dropped.
export async function detect (detector, canvas, labels, { threshold = 0.15, maxBoxArea = 0.4, maxResults = 10 } = {}) {
  const { pipe, RawImage } = detector
  const raw = await pipe(RawImage.fromCanvas(canvas), labels, { threshold, percentage: false })
  const W = canvas.width
  const H = canvas.height
  const kept = []
  for (const d of raw.sort((a, b) => b.score - a.score)) {
    const box = {
      xmin: Math.max(0, d.box.xmin), ymin: Math.max(0, d.box.ymin),
      xmax: Math.min(W, d.box.xmax), ymax: Math.min(H, d.box.ymax)
    }
    const area = (box.xmax - box.xmin) * (box.ymax - box.ymin)
    if (area <= 0 || area / (W * H) > maxBoxArea) continue
    if (kept.some((k) => iou(k.box, box) > 0.3)) continue
    kept.push({ label: d.label, score: d.score, box })
    if (kept.length >= maxResults) break
  }
  return kept
}
