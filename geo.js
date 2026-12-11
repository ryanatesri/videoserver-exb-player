// Video pixel -> ground (WGS84 lon/lat). Prefers the SDK's sensor model (camera ray cast, exact for oblique video),
// then the service's ground control point grid, a homography from the four frame corners, and the frame center.

// 3x3 homography mapping src[i] -> dst[i] for four point pairs ([x, y] arrays).
export function homography (src, dst) {
  const A = []
  const b = []
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i]
    const [u, v] = dst[i]
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u)
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v)
  }
  // Gaussian elimination with partial pivoting.
  for (let c = 0; c < 8; c++) {
    let p = c
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
    if (Math.abs(A[p][c]) < 1e-12) return null
    ;[A[c], A[p]] = [A[p], A[c]]
    ;[b[c], b[p]] = [b[p], b[c]]
    for (let r = c + 1; r < 8; r++) {
      const f = A[r][c] / A[c][c]
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]
      b[r] -= f * b[c]
    }
  }
  const h = new Array(8)
  for (let r = 7; r >= 0; r--) {
    let s = b[r]
    for (let k = r + 1; k < 8; k++) s -= A[r][k] * h[k]
    h[r] = s / A[r][r]
  }
  return [...h, 1]
}

export function applyHomography (H, x, y) {
  const w = H[6] * x + H[7] * y + H[8]
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w]
}

// The GCP grid may use another resolution than the decoded video (3840x2160 for a 1920x1080 stream) and
// image coordinates with y pointing up (0 at the top row, -height at the bottom). Map a video pixel into it.
export function toGridPixel (gcps, px, py, width, height) {
  if (!gcps?.length || !width || !height) return [px, py]
  const xs = gcps.map((g) => g.x)
  const ys = gcps.map((g) => g.y)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const yUp = maxY <= 0 && minY < 0
  if (maxX <= width * 1.01 && Math.max(Math.abs(minY), Math.abs(maxY)) <= height * 1.01) return [px, yUp ? -py : py]
  if (!(maxX > minX && maxY > minY)) return [px, py]
  const fx = px / width
  const fy = py / height
  return [minX + fx * (maxX - minX), yUp ? maxY - fy * (maxY - minY) : minY + fy * (maxY - minY)]
}

// Bilinear/barycentric interpolation inside the GCP grid ({x, y, lat, lon}); null outside it.
export function fromGroundControlPoints (gcps, px, py) {
  if (!gcps || gcps.length < 3) return null
  const xs = [...new Set(gcps.map((g) => g.x))].sort((a, b) => a - b)
  const ys = [...new Set(gcps.map((g) => g.y))].sort((a, b) => a - b)
  const xi = xs.findIndex((x, i) => i < xs.length - 1 && px >= x && px <= xs[i + 1])
  const yi = ys.findIndex((y, i) => i < ys.length - 1 && py >= y && py <= ys[i + 1])
  if (xi < 0 || yi < 0) return null
  const at = (x, y) => gcps.find((g) => g.x === x && g.y === y)
  const corners = [at(xs[xi], ys[yi]), at(xs[xi + 1], ys[yi]), at(xs[xi + 1], ys[yi + 1]), at(xs[xi], ys[yi + 1])]
  if (corners.some((c) => !c)) return null
  const H = homography(corners.map((c) => [c.x, c.y]), corners.map((c) => [c.lon, c.lat]))
  return H ? applyHomography(H, px, py) : null
}

const ringOf = (polygon) => {
  const ring = polygon?.rings?.[0]
  if (!ring || ring.length < 4) return null
  const pts = ring.length >= 5 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring
  return pts.length === 4 ? pts : null
}

// MISB ST 0601 corner order: 1 upper-left, 2 upper-right, 3 lower-right, 4 lower-left.
export function fromFrameCorners (outline, width, height, px, py) {
  const corners = ringOf(outline)
  if (!corners) return null
  const H = homography([[0, 0], [width, 0], [width, height], [0, height]], corners)
  return H ? applyHomography(H, px, py) : null
}

const isLonLat = (lon, lat) => Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90 && (lon !== 0 || lat !== 0)

// Telemetry geometry in WGS84. Falls back to the raw coordinates when they are already geographic (e.g. WGS84 3D,
// wkid 4979, or no spatial reference) and the projection cannot be applied.
function geographic (geometry, toWGS84) {
  if (!geometry) return null
  let g = null
  try { g = toWGS84(geometry) } catch { g = null }
  if (g) return g
  const sr = geometry.spatialReference
  if (sr && !sr.isGeographic && sr.wkid) return null
  const first = geometry.rings?.[0]?.[0] ?? (geometry.x != null ? [geometry.x, geometry.y] : null)
  return first && isLonLat(first[0], first[1]) ? geometry : null
}

const meta = (layer, tag) => {
  const v = layer.metadata?.get?.(tag)?.value
  return typeof v === 'number' && isFinite(v) ? v : null
}

function sensorOf (layer, toWGS84) {
  const s = geographic(layer.telemetry?.sensorLocation, toWGS84)
  if (s && isLonLat(s.x, s.y)) return { lon: s.x, lat: s.y }
  const lat = meta(layer, 10013)
  const lon = meta(layer, 10014)
  return isLonLat(lon, lat) ? { lon, lat } : null
}

// MISB ST 0601 corner points: full corners (tags 82-89), else frame center (23/24) + offsets (26-33).
function metadataCorners (layer) {
  const full = [0, 1, 2, 3].map((i) => [meta(layer, 10083 + i * 2), meta(layer, 10082 + i * 2)])
  if (full.every(([lon, lat]) => isLonLat(lon, lat))) return full
  const lat0 = meta(layer, 10023)
  const lon0 = meta(layer, 10024)
  if (!isLonLat(lon0, lat0)) return null
  const offset = [0, 1, 2, 3].map((i) => [meta(layer, 10027 + i * 2), meta(layer, 10026 + i * 2)])
  if (offset.some(([dlon, dlat]) => dlon == null || dlat == null)) return null
  const corners = offset.map(([dlon, dlat]) => [lon0 + dlon, lat0 + dlat])
  return corners.every(([lon, lat]) => isLonLat(lon, lat)) ? corners : null
}

// Ground positions farther than this from the drone are treated as bad metadata, unless the frame outline itself
// reaches farther (oblique video looking toward the horizon); then the limit grows with it, up to MAX_RANGE_CAP_M.
const MAX_RANGE_M = 3000
const MAX_RANGE_CAP_M = 30000

function rangeLimit (sensor, outline) {
  const ring = outline?.rings?.[0]
  if (!sensor || !ring?.length) return MAX_RANGE_M
  const far = Math.max(...ring.map(([lon, lat]) => (isLonLat(lon, lat) ? metersBetween(sensor, { lon, lat }) : 0)))
  return Math.min(MAX_RANGE_CAP_M, Math.max(MAX_RANGE_M, far * 1.5))
}

// The SDK's sensor model (VideoLayer.toGround): a camera ray cast from the drone's position and angles. Exact for
// oblique video; only available when the metadata carries the full MISB sensor and platform angles.
function fromSensorModel (layer, px, py, toWGS84) {
  if (typeof layer.toGround !== 'function') return null
  let p = null
  try { p = layer.toGround(px, py) } catch { p = null }
  const g = p && geographic(p, toWGS84)
  return g && isLonLat(g.x, g.y) ? [g.x, g.y] : null
}

// Each method in order, with its result: { method, point, error }. `size` ({ width, height }) is used when the
// layer does not report the video size.
function groundCandidates (layer, px, py, toWGS84, size = {}) {
  const t = layer.telemetry
  const width = layer.videoWidth || size.width
  const height = layer.videoHeight || size.height
  const out = []
  const sm = layer.controller?.sensorModel ?? layer._controller?.sensorModel
  const smError = typeof layer.toGround !== 'function' ? 'not in this SDK' : sm?.metadataSupportsTransforms ? 'pixel is at or above the horizon' : 'metadata lacks sensor angles'
  out.push({ method: 'sensor model', point: fromSensorModel(layer, px, py, toWGS84), error: smError })
  const gcps = layer.groundControlPoints
  if (gcps?.length >= 3) {
    const [gx, gy] = toGridPixel(gcps, px, py, width, height)
    out.push({ method: 'ground control points', point: fromGroundControlPoints(gcps, gx, gy), error: 'pixel outside the grid' })
  } else out.push({ method: 'ground control points', point: null, error: 'none' })
  const outline = geographic(t?.frameOutline, toWGS84)
  const ring = ringOf(outline)
  if (!t?.frameOutline) out.push({ method: 'frame corners', point: null, error: 'no frame outline' })
  else if (!outline) out.push({ method: 'frame corners', point: null, error: `outline in wkid ${t.frameOutline.spatialReference?.wkid ?? 'none'} not convertible` })
  else if (!ring) out.push({ method: 'frame corners', point: null, error: `outline has ${outline.rings?.[0]?.length ?? 0} vertices, not 4 corners` })
  else if (!width || !height) out.push({ method: 'frame corners', point: null, error: 'video size unknown' })
  else out.push({ method: 'frame corners', point: fromFrameCorners(outline, width, height, px, py), error: 'degenerate corners' })
  const corners = metadataCorners(layer)
  if (corners && width && height) {
    const H = homography([[0, 0], [width, 0], [width, height], [0, height]], corners)
    out.push({ method: 'frame corners (metadata)', point: H && applyHomography(H, px, py), error: 'degenerate corners' })
  } else out.push({ method: 'frame corners (metadata)', point: null, error: corners ? 'video size unknown' : 'no corner tags' })
  const center = geographic(t?.frameCenter, toWGS84)
  const metaCenter = [meta(layer, 10024), meta(layer, 10023)]
  out.push({ method: 'frame center (approximate)', point: center ? [center.x, center.y] : null, error: 'no frame center' })
  out.push({ method: 'frame center tags (approximate)', point: isLonLat(...metaCenter) ? metaCenter : null, error: 'no frame center tags' })
  const pts = outline?.rings?.[0]?.slice(0, -1)
  out.push({
    method: 'frame footprint (approximate)',
    point: pts?.length >= 3 ? [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length] : null,
    error: 'no frame outline'
  })
  return { candidates: out, sensor: sensorOf(layer, toWGS84), limit: rangeLimit(sensorOf(layer, toWGS84), outline) }
}

// toWGS84(geometry) must return the geometry in WGS84 (geographic) coordinates.
export function pixelToGround (layer, px, py, toWGS84, size) {
  const { candidates, sensor, limit } = groundCandidates(layer, px, py, toWGS84, size)
  for (const c of candidates) {
    const p = c.point
    if (p && isLonLat(p[0], p[1]) && (!sensor || metersBetween(sensor, { lon: p[0], lat: p[1] }) <= limit)) return { lon: p[0], lat: p[1], method: c.method }
  }
  return null
}

// Why pixelToGround found nothing: one short reason per method, for the status line.
export function whyNoGround (layer, toWGS84, px = (layer.videoWidth || 0) / 2, py = (layer.videoHeight || 0) / 2, size) {
  const t = layer.telemetry
  if (!layer.metadata?.size && !t?.frameOutline && !t?.frameCenter && !layer.groundControlPoints?.length) {
    return 'the video has no position metadata at those moments'
  }
  const { candidates, sensor, limit } = groundCandidates(layer, px, py, toWGS84, size)
  const dist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`)
  const parts = candidates.map((c) => {
    const p = c.point
    if (!p || !isLonLat(p[0], p[1])) return `${c.method}: ${c.error}`
    return sensor ? `${c.method}: ${dist(metersBetween(sensor, { lon: p[0], lat: p[1] }))} from the drone` : `${c.method}: no drone position`
  })
  return `no method gave a position within ${dist(limit)} of the drone${sensor ? '' : ' (drone position unknown)'} (${parts.join('; ')})`
}

// Approximate ground distance in metres between two lon/lat points.
export function metersBetween (a, b) {
  const k = Math.PI / 180
  const x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k)
  const y = (b.lat - a.lat) * k
  return Math.hypot(x, y) * 6371008.8
}
