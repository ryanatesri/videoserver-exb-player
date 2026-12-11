// Video pixel -> ground (WGS84 lon/lat). Prefers the SDK's sensor model (camera ray cast, exact for oblique video),
// then the service's ground control point grid, a homography from the four frame corners, and the frame center.

// Solve the n x n system A x = b (Gaussian elimination with partial pivoting); null when singular.
function solve (A, b) {
  const n = b.length
  A = A.map((r) => [...r])
  b = [...b]
  const scale = Math.max(...A.flat().map(Math.abs)) || 1
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
    if (Math.abs(A[p][c]) < 1e-12 * scale) return null
    ;[A[c], A[p]] = [A[p], A[c]]
    ;[b[c], b[p]] = [b[p], b[c]]
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c]
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k]
      b[r] -= f * b[c]
    }
  }
  const x = new Array(n)
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r]
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k]
    x[r] = s / A[r][r]
  }
  return x.every(Number.isFinite) ? x : null
}

// 3x3 homography mapping src[i] -> dst[i] ([x, y] arrays): exact for four pairs, least squares for more.
export function homography (src, dst) {
  if (src.length < 4 || src.length !== dst.length) return null
  const A = []
  const b = []
  for (let i = 0; i < src.length; i++) {
    const [x, y] = src[i]
    const [u, v] = dst[i]
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u)
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v)
  }
  let h
  if (src.length === 4) h = solve(A, b)
  else {
    const AtA = Array.from({ length: 8 }, (_, i) => Array.from({ length: 8 }, (_, j) => A.reduce((s, r) => s + r[i] * r[j], 0)))
    const Atb = Array.from({ length: 8 }, (_, i) => A.reduce((s, r, k) => s + r[i] * b[k], 0))
    h = solve(AtA, Atb)
  }
  return h ? [...h, 1] : null
}

// Homography between pixel points and lon/lat points, conditioned in a local metric frame (metres around the mean)
// so that least squares over many points stays accurate. Returns (px, py) -> [lon, lat] or null.
function pixelToLonLatFit (pixels, lonlats) {
  const n = pixels.length
  const mx = pixels.reduce((s, p) => s + p[0], 0) / n
  const my = pixels.reduce((s, p) => s + p[1], 0) / n
  const ps = Math.sqrt(pixels.reduce((s, p) => s + (p[0] - mx) ** 2 + (p[1] - my) ** 2, 0) / n) || 1
  const lon0 = lonlats.reduce((s, p) => s + p[0], 0) / n
  const lat0 = lonlats.reduce((s, p) => s + p[1], 0) / n
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180)
  const ky = 110540
  const H = homography(pixels.map(([x, y]) => [(x - mx) / ps, (y - my) / ps]), lonlats.map(([lon, lat]) => [((lon - lon0) * kx) / 1000, ((lat - lat0) * ky) / 1000]))
  if (!H) return null
  return (px, py) => {
    const [e, nn] = applyHomography(H, (px - mx) / ps, (py - my) / ps)
    return [lon0 + (e * 1000) / kx, lat0 + (nn * 1000) / ky]
  }
}

export function applyHomography (H, x, y) {
  const w = H[6] * x + H[7] * y + H[8]
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w]
}

// ---- Ground control points ({x, y, lat, lon}: a grid of video positions with their ground positions) ----
// Services write the grid in different pixel spaces: the decoded resolution, a multiple of it (3840x2160 for a
// 1920x1080 stream), a fraction of it, or 0..1; y may point down (0..height) or up (0..-height). The SDK's own
// overlay ignores x/y and assumes a row-major grid over the whole frame. Handle all of these.

const SNAP = [0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1, 1.5, 2, 3, 4]
const snapScale = (s) => {
  if (!(s > 0)) return null
  const best = SNAP.reduce((a, b) => (Math.abs(b / s - 1) < Math.abs(a / s - 1) ? b : a))
  return Math.abs(best / s - 1) <= 0.06 ? best : null
}
const finiteGcp = (g) => g && [g.x, g.y, g.lat, g.lon].every((v) => typeof v === 'number' && Number.isFinite(v)) && isLonLat(g.lon, g.lat)
const rangeOf = (vals) => [Math.min(...vals), Math.max(...vals)]

// Values that differ by less than tol count as one grid line.
function gridLines (vals, tol) {
  const s = [...vals].sort((a, b) => a - b)
  const out = []
  for (const v of s) if (!out.length || v - out[out.length - 1] > tol) out.push(v)
  return out
}

// How video pixels (0..width, 0..height, y down) map into the grid's coordinates.
export function gridFrame (gcps, width, height) {
  const ident = { toGrid: (px, py) => [px, py], label: 'video pixels' }
  if (!gcps?.length || !width || !height) return ident
  const [minX, maxX] = rangeOf(gcps.map((g) => g.x))
  const [minY, maxY] = rangeOf(gcps.map((g) => g.y))
  const yUp = maxY <= 0 && minY < 0
  const yExt = yUp ? -minY : maxY
  const sign = yUp ? -1 : 1
  if (maxX > 0 && maxX <= 1.0001 && minX >= -0.0001 && yExt <= 1.0001 && minY * sign >= -0.0001) {
    return { toGrid: (px, py) => [px / width, (sign * py) / height], label: 'normalized 0..1' + (yUp ? ', y up' : '') }
  }
  const s = snapScale(maxX / width) ?? snapScale(yExt / height)
  if (s && maxX <= width * s * 1.06 && yExt <= height * s * 1.06) {
    return { toGrid: (px, py) => [px * s, sign * py * s], label: `video pixels x${+s.toFixed(3)}` + (yUp ? ', y up' : '') }
  }
  if (maxX <= width * 1.01 && yExt <= height * 1.01) return { toGrid: (px, py) => [px, sign * py], label: 'video pixels' + (yUp ? ', y up' : '') }
  if (!(maxX > minX && maxY > minY)) return ident
  // Unknown scale: assume the grid spans the whole frame.
  return {
    toGrid: (px, py) => [minX + (px / width) * (maxX - minX), yUp ? maxY - (py / height) * (maxY - minY) : minY + (py / height) * (maxY - minY)],
    label: 'stretched to the frame' + (yUp ? ', y up' : '')
  }
}

// Kept for callers of earlier versions.
export function toGridPixel (gcps, px, py, width, height) {
  return gridFrame(gcps, width, height).toGrid(px, py)
}

// Interpolate inside the GCP grid; null outside it. A regular grid uses the containing cell (like the SDK);
// an irregular one a least-squares homography over the nearest points.
export function fromGroundControlPoints (gcps, px, py) {
  gcps = (gcps || []).filter(finiteGcp)
  if (gcps.length < 3) return null
  const [minX, maxX] = rangeOf(gcps.map((g) => g.x))
  const [minY, maxY] = rangeOf(gcps.map((g) => g.y))
  const tolX = (maxX - minX) * 0.005
  const tolY = (maxY - minY) * 0.005
  const xs = gridLines(gcps.map((g) => g.x), tolX)
  const ys = gridLines(gcps.map((g) => g.y), tolY)
  const xi = xs.findIndex((x, i) => i < xs.length - 1 && px >= x - tolX && px <= xs[i + 1] + tolX)
  const yi = ys.findIndex((y, i) => i < ys.length - 1 && py >= y - tolY && py <= ys[i + 1] + tolY)
  if (xi >= 0 && yi >= 0) {
    const at = (x, y) => gcps.find((g) => Math.abs(g.x - x) <= tolX && Math.abs(g.y - y) <= tolY)
    const corners = [at(xs[xi], ys[yi]), at(xs[xi + 1], ys[yi]), at(xs[xi + 1], ys[yi + 1]), at(xs[xi], ys[yi + 1])]
    if (corners.every(Boolean)) {
      const f = pixelToLonLatFit(corners.map((c) => [c.x, c.y]), corners.map((c) => [c.lon, c.lat]))
      const p = f && f(px, py)
      if (p && isLonLat(p[0], p[1])) return p
    }
  }
  if (gcps.length < 4) return null
  // Irregular grid: nearest points, only inside (or within one spacing of) the grid.
  const nn = gcps.map((g) => Math.min(...gcps.filter((h) => h !== g).map((h) => Math.hypot(h.x - g.x, h.y - g.y))))
  const spacing = [...nn].sort((a, b) => a - b)[Math.floor(nn.length / 2)]
  const near = gcps.map((g) => ({ g, d: Math.hypot(g.x - px, g.y - py) })).sort((a, b) => a.d - b.d)
  if (!(spacing > 0) || near[0].d > spacing * 1.5) return null
  const pick = near.slice(0, Math.min(9, near.length)).map((n) => n.g)
  const f = pixelToLonLatFit(pick.map((c) => [c.x, c.y]), pick.map((c) => [c.lon, c.lat]))
  const p = f && f(px, py)
  return p && isLonLat(p[0], p[1]) ? p : null
}

// GCP placement with diagnostics: { point, info }. When the x/y values carry no layout (all equal), fall back to
// the SDK's assumption: a k x k row-major grid over the whole frame. When the drone position is known and the
// grid's near edge comes out at the top of the frame, flip the vertical axis (oblique video always sees nearer
// ground lower in the frame).
export function gcpLookup (rawGcps, px, py, width, height, sensor) {
  const num = (...vs) => vs.find((v) => typeof v === 'number' && Number.isFinite(v))
  const norm = (rawGcps || []).map((g) => g && ({ x: num(g.x, g.pixelX, g.px), y: num(g.y, g.pixelY, g.py), lat: num(g.lat, g.latitude), lon: num(g.lon, g.lng, g.longitude) }))
  const geo = norm.filter((g) => g && isLonLat(g.lon, g.lat))
  let gcps = norm.filter(finiteGcp)
  const n0 = rawGcps?.length ?? 0
  const kk = Math.round(Math.sqrt(geo.length))
  if (gcps.length < 3 && geo.length === n0 && kk * kk === n0 && kk >= 2) gcps = geo.map((g) => ({ ...g, x: 0, y: 0 }))
  const n = gcps.length
  if (n < 3) return { point: null, info: `${n0} points, ${n} with pixel and ground positions${n0 ? `, keys ${Object.keys(rawGcps[0] || {}).join('/')}` : ''}` }
  const [minX, maxX] = rangeOf(gcps.map((g) => g.x))
  const [minY, maxY] = rangeOf(gcps.map((g) => g.y))
  const fmt = (v) => (Math.abs(v) >= 10 ? Math.round(v) : +v.toFixed(3))
  const k = Math.round(Math.sqrt(n))
  let frame
  if ((maxX - minX <= 0 || maxY - minY <= 0) && k * k === n && k >= 2 && width && height) {
    gcps = gcps.map((g, i) => ({ ...g, x: ((i % k) / (k - 1)) * width, y: (Math.floor(i / k) / (k - 1)) * height }))
    frame = { toGrid: (x, y) => [x, y], label: `row-major ${k}x${k} by index` }
  } else frame = gridFrame(gcps, width, height)
  let toGrid = frame.toGrid
  let flipped = false
  if (sensor && height) {
    // Correlate each point's frame row with its distance from the drone (rows recovered by inverting toGrid).
    const [, gy0] = toGrid(0, 0)
    const [, gy1] = toGrid(0, height)
    if (gy1 !== gy0) {
      const rows = gcps.map((g) => (g.y - gy0) / (gy1 - gy0))
      const dist = gcps.map((g) => Math.log(1 + metersBetween(sensor, g)))
      const mr = rows.reduce((s, v) => s + v, 0) / n
      const md = dist.reduce((s, v) => s + v, 0) / n
      let sxy = 0; let sxx = 0; let syy = 0
      for (let i = 0; i < n; i++) { sxy += (rows[i] - mr) * (dist[i] - md); sxx += (rows[i] - mr) ** 2; syy += (dist[i] - md) ** 2 }
      const r = sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0
      if (r > 0.5) { flipped = true; const base = toGrid; toGrid = (x, y) => base(x, height - y) }
    }
  }
  const [gx, gy] = toGrid(px, py)
  const point = fromGroundControlPoints(gcps, gx, gy)
  const row = maxY - minY <= 0 && !frame.label.startsWith('row-major') ? ', a single row of points (not a grid)' : ''
  const far = sensor ? `, ${rangeOf(gcps.map((g) => metersBetween(sensor, g))).map((m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`)).join('..')} from the drone` : ''
  const info = `${n} points, x ${fmt(minX)}..${fmt(maxX)}, y ${fmt(minY)}..${fmt(maxY)}${row}${far}, video ${width || '?'}x${height || '?'}, ${frame.label}${flipped ? ', flipped' : ''}, pixel at (${fmt(gx)}, ${fmt(gy)})`
  return { point, info }
}

const ringOf = (polygon) => {
  const ring = polygon?.rings?.[0]
  if (!ring || ring.length < 4) return null
  const pts = ring.length >= 5 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring
  return pts.length === 4 ? pts : null
}

const openRing = (polygon) => {
  const ring = polygon?.rings?.[0]?.filter(([lon, lat]) => isLonLat(lon, lat))
  if (!ring || ring.length < 4) return null
  const last = ring[ring.length - 1]
  return ring[0][0] === last[0] && ring[0][1] === last[1] ? ring.slice(0, -1) : ring
}

// The four frame corners of an outline in MISB order (upper-left, upper-right, lower-right, lower-left). Four
// vertices are taken as given. A densified outline (e.g. 32 vertices along the frame edges, as Esri's
// EsriFrameOutline tag carries for oblique video) is reduced to the four vertices where it turns most, ordered
// clockwise with the lower edge (lower-right -> lower-left) the one nearest the drone.
export function outlineCorners (outline, sensor) {
  const four = ringOf(outline)
  if (four) return four
  const pts = openRing(outline)
  if (!pts || pts.length < 5) return null
  const lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length
  const kx = Math.cos((lat0 * Math.PI) / 180)
  const xy = pts.map(([lon, lat]) => [lon * kx, lat])
  const n = xy.length
  const turn = xy.map((p, i) => {
    const a = xy[(i - 1 + n) % n]
    const b = xy[(i + 1) % n]
    const a1 = Math.atan2(p[1] - a[1], p[0] - a[0])
    const a2 = Math.atan2(b[1] - p[1], b[0] - p[0])
    let d = Math.abs(a2 - a1)
    if (d > Math.PI) d = 2 * Math.PI - d
    return { i, d }
  })
  const top = turn.sort((a, b) => b.d - a.d).slice(0, 4)
  if (top.length < 4 || top[3].d < 0.2) return null
  const idx = top.map((t) => t.i).sort((a, b) => a - b)
  let c = idx.map((i) => pts[i])
  const area = c.reduce((s, p, i) => { const q = c[(i + 1) % 4]; return s + (p[0] * kx * q[1] - q[0] * kx * p[1]) }, 0)
  if (area > 0) c = c.reverse()
  if (sensor) {
    const mid = (a, b) => ({ lon: (a[0] + b[0]) / 2, lat: (a[1] + b[1]) / 2 })
    let best = 0
    let bestD = Infinity
    for (let r = 0; r < 4; r++) {
      const d = metersBetween(sensor, mid(c[(r + 2) % 4], c[(r + 3) % 4]))
      if (d < bestD) { bestD = d; best = r }
    }
    c = [0, 1, 2, 3].map((k) => c[(best + k) % 4])
  }
  return c
}

// Frame corners in MISB ST 0601 order: 1 upper-left, 2 upper-right, 3 lower-right, 4 lower-left.
export function fromFrameCorners (outline, width, height, px, py, sensor) {
  const corners = outlineCorners(outline, sensor)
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

// Corner points: Esri corner tags (90052-90059), MISB full corners (tags 82-89), else MISB frame center (23/24)
// + offsets (26-33).
function metadataCorners (layer) {
  const esri = [0, 1, 2, 3].map((i) => [meta(layer, 90053 + i * 2), meta(layer, 90052 + i * 2)])
  if (esri.every(([lon, lat]) => isLonLat(lon, lat))) return esri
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

// ---- Fitted camera ----
// A pinhole camera at the drone (yaw, pitch, roll, focal length, height above a flat ground) fitted in pixel space to
// every ground correspondence the metadata carries: the ground control points (even a single row, which cannot be
// interpolated as a grid) and the densified frame outline (vertices spaced along the frame edges). Then a pixel is
// placed by casting its ray to the ground. Works when the SDK has no sensor angles and the outline runs to the
// horizon (oblique video), where a four-corner homography is meaningless.

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

function cameraAxes (p) {
  const [yaw, pitch, roll] = p
  const cy = Math.cos(yaw); const sy = Math.sin(yaw); const cp = Math.cos(pitch); const sp = Math.sin(pitch)
  const f = [sy * cp, cy * cp, -sp]
  const r0 = [cy, -sy, 0]
  const u0 = [r0[1] * f[2] - r0[2] * f[1], r0[2] * f[0] - r0[0] * f[2], r0[0] * f[1] - r0[1] * f[0]]
  const cr = Math.cos(roll); const sr = Math.sin(roll)
  return { f, r: r0.map((v, i) => v * cr + u0[i] * sr), u: u0.map((v, i) => v * cr - r0[i] * sr) }
}

// p = [yaw, pitch (down), roll, ln focal px, ln height m]; ground point (e, n) metres from the drone.
export function cameraProject (p, width, height, e, n) {
  const { f, r, u } = cameraAxes(p)
  const F = Math.exp(p[3])
  const d = [e, n, -Math.exp(p[4])]
  const zc = dot(d, f)
  if (!(zc > 1e-6)) return null
  return [width / 2 + (F * dot(d, r)) / zc, height / 2 - (F * dot(d, u)) / zc]
}

// Ground (e, n) metres from the drone for a pixel, or null at or above the horizon.
export function cameraRay (p, width, height, x, y) {
  const { f, r, u } = cameraAxes(p)
  const F = Math.exp(p[3])
  const a = (x - width / 2) / F
  const b = (height / 2 - y) / F
  const dir = [0, 1, 2].map((i) => f[i] + a * r[i] + b * u[i])
  if (!(dir[2] < -1e-6)) return null
  const t = Math.exp(p[4]) / -dir[2]
  return [t * dir[0], t * dir[1]]
}

const toEN = (o) => {
  const k = Math.PI / 180
  const c = Math.cos(o.lat * k) * k * 6371008.8
  return { en: (lon, lat) => [(lon - o.lon) * c, (lat - o.lat) * k * 6371008.8], lonlat: (e, n) => [o.lon + e / c, o.lat + n / (k * 6371008.8)] }
}

// Correspondences: { e, n, x, y, t } with t = unit pixel direction along a frame edge (outline vertices, whose
// position along the edge is less certain than across it) or null (exact points).
// Fit by Levenberg-Marquardt with a Cauchy loss over several starts; null when nothing fits.
export function fitCamera (corr, width, height) {
  if (corr.length < 4) return null
  const c = 0.03 * width
  const resid = (p) => {
    const out = []
    for (const k of corr) {
      const q = cameraProject(p, width, height, k.e, k.n)
      if (!q) { out.push(width, width); continue }
      const dx = q[0] - k.x
      const dy = q[1] - k.y
      if (k.t) { out.push(-dx * k.t[1] + dy * k.t[0], 0.3 * (dx * k.t[0] + dy * k.t[1])) } else out.push(dx, dy)
    }
    return out
  }
  const cost = (r) => r.reduce((s, v) => s + Math.log(1 + (v / c) ** 2), 0)
  const lo = [-Infinity, -0.2, -0.6, Math.log(width * 0.2), Math.log(2)]
  const hi = [Infinity, Math.PI / 2, 0.6, Math.log(width * 30), Math.log(6000)]
  const clamp = (p) => p.map((v, i) => Math.min(hi[i], Math.max(lo[i], v)))
  const lm = (p) => {
    let r = resid(p)
    let best = cost(r)
    let lambda = 1e-2
    for (let it = 0; it < 80; it++) {
      const w = r.map((v) => 1 / (1 + (v / c) ** 2))
      const J = p.map((_, j) => {
        const q = [...p]; const h = 1e-5 * Math.max(1, Math.abs(p[j])); q[j] += h
        const r2 = resid(q)
        return r2.map((v, i) => (v - r[i]) / h)
      })
      const A = p.map((_, i) => p.map((__, j) => J[i].reduce((s, v, k) => s + w[k] * v * J[j][k], 0)))
      const g = p.map((_, i) => J[i].reduce((s, v, k) => s + w[k] * v * r[k], 0))
      let improved = false
      for (let tries = 0; tries < 8 && !improved; tries++) {
        const d = solve(A.map((row, i) => row.map((v, j) => v + (i === j ? lambda * (v + 1e-9) : 0))), g.map((v) => -v))
        if (!d) { lambda *= 10; continue }
        const q = clamp(p.map((v, i) => v + d[i]))
        const rq = resid(q)
        const cq = cost(rq)
        if (cq < best) {
          const step = Math.max(...d.map(Math.abs))
          p = q; r = rq; lambda = Math.max(1e-7, lambda / 3); improved = true
          if (best - cq < 1e-9 * (1 + best) && step < 1e-7) return { p, cost: cq, r }
          best = cq
        } else lambda *= 10
      }
      if (!improved) break
    }
    return { p, cost: best, r }
  }
  const near = [...corr].sort((a, b) => Math.hypot(a.e, a.n) - Math.hypot(b.e, b.n)).slice(0, Math.max(2, Math.ceil(corr.length / 2)))
  const yaw0 = Math.atan2(near.reduce((s, k) => s + k.e, 0), near.reduce((s, k) => s + k.n, 0))
  let best = null
  for (const pitch of [10, 25, 45, 70]) {
    for (const hfov of [35, 70]) {
      for (const h of [40, 150]) {
        const F = width / 2 / Math.tan((hfov * Math.PI) / 360)
        const fit = lm([yaw0, (pitch * Math.PI) / 180, 0, Math.log(F), Math.log(h)])
        if (!best || fit.cost < best.cost) best = fit
      }
    }
  }
  return best
}

// GCPs as { lon, lat, x, y } in video pixels (y down): all readings of the grid's pixel space, each vertical
// orientation (a single row says nothing about which edge it is on).
function gcpPixelHypotheses (rawGcps, width, height) {
  const num = (...vs) => vs.find((v) => typeof v === 'number' && Number.isFinite(v))
  const norm = (rawGcps || []).map((g) => g && ({ x: num(g.x, g.pixelX, g.px), y: num(g.y, g.pixelY, g.py), lat: num(g.lat, g.latitude), lon: num(g.lon, g.lng, g.longitude) }))
  const geo = norm.filter((g) => g && isLonLat(g.lon, g.lat))
  let gcps = norm.filter(finiteGcp)
  if (gcps.length < 2) {
    const k = Math.round(Math.sqrt(geo.length))
    if (k >= 2 && k * k === geo.length) return [geo.map((g, i) => ({ ...g, x: ((i % k) / (k - 1)) * width, y: (Math.floor(i / k) / (k - 1)) * height }))]
    return [[]]
  }
  const fr = gridFrame(gcps, width, height)
  const [gx0, gy0] = fr.toGrid(0, 0)
  const [gx1, gy1] = fr.toGrid(width, height)
  if (gx1 === gx0 || gy1 === gy0) return [[]]
  gcps = gcps.map((g) => ({ ...g, x: ((g.x - gx0) / (gx1 - gx0)) * width, y: ((g.y - gy0) / (gy1 - gy0)) * height }))
  return [gcps, gcps.map((g) => ({ ...g, y: height - g.y }))]
}

// Outline vertices with their pixel positions along the frame edges: one assignment per way of finding the corners
// (the sharpest turns; or, for an outline densified evenly along the edges, the run of vertices nearest the drone
// as the bottom edge, which still works when the service clipped the far edge at the horizon).
function outlinePixels (outline, sensor, width, height) {
  const pts = openRing(outline)
  if (!pts || pts.length < 4) return []
  const n = pts.length
  const px = [[0, 0], [width, 0], [width, height], [0, height]]
  const assign = (ci, dir, steps) => {
    const out = []
    for (let k = 0; k < 4; k++) {
      const a = px[k]
      const b = px[(k + 1) % 4]
      const len = Math.hypot(b[0] - a[0], b[1] - a[1])
      for (let s = 0; s < steps[k]; s++) {
        const v = pts[(((ci[k] + dir * s) % n) + n) % n]
        const f = s / steps[k]
        out.push({ lon: v[0], lat: v[1], x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, t: s === 0 ? null : [(b[0] - a[0]) / len, (b[1] - a[1]) / len] })
      }
    }
    return out
  }
  const hyps = []
  const corners = outlineCorners(outline, sensor)
  if (corners) {
    const ci = corners.map((v) => pts.findIndex((p) => p[0] === v[0] && p[1] === v[1]))
    if (ci.every((i) => i >= 0)) {
      const fwd = [0, 1, 2, 3].map((k) => (ci[(k + 1) % 4] - ci[k] + n) % n)
      const back = [0, 1, 2, 3].map((k) => (ci[k] - ci[(k + 1) % 4] + n) % n)
      const dir = fwd.reduce((s, v) => s + v, 0) === n ? 1 : back.reduce((s, v) => s + v, 0) === n ? -1 : 0
      if (dir) hyps.push(assign(ci, dir, dir > 0 ? fwd : back))
      else hyps.push(corners.map((v, k) => ({ lon: v[0], lat: v[1], x: px[k][0], y: px[k][1], t: null })))
    }
  }
  if (sensor && n % 4 === 0 && n > 4) {
    const m = n / 4
    const d = pts.map(([lon, lat]) => metersBetween(sensor, { lon, lat }))
    let start = 0
    let bestD = Infinity
    for (let i = 0; i < n; i++) {
      let s = 0
      for (let j = 0; j <= m; j++) s = Math.max(s, d[(i + j) % n])
      if (s < bestD) { bestD = s; start = i }
    }
    const a = pts[start]
    const b = pts[(start + m) % n]
    const kx = Math.cos((sensor.lat * Math.PI) / 180)
    const vx = ((a[0] + b[0]) / 2 - sensor.lon) * kx
    const vy = (a[1] + b[1]) / 2 - sensor.lat
    const leftA = vx * (a[1] - sensor.lat) - vy * (a[0] - sensor.lon) * kx > 0
    // Clockwise order UL, UR, LR, LL: LR -> LL is the bottom edge.
    const lr = leftA ? (start + m) % n : start
    const dir = leftA ? -1 : 1
    const ci = [2, 3, 0, 1].map((k) => (((lr + dir * m * k) % n) + n) % n)
    hyps.push(assign(ci, dir, [m, m, m, m]))
  }
  return hyps
}

const cameraCache = new Map()

// { toGround(px, py) -> [lon, lat] | null, info } or { error }.
export function fittedCamera (rawGcps, outline, sensor, width, height) {
  if (!sensor) return { error: 'no drone position' }
  if (!width || !height) return { error: 'video size unknown' }
  const key = JSON.stringify([width, height, sensor.lon, sensor.lat, (rawGcps || []).map((g) => g && [g.x, g.y, g.lat, g.lon, g.pixelX, g.pixelY, g.latitude, g.longitude]), outline?.rings?.[0]])
  if (cameraCache.has(key)) return cameraCache.get(key)
  const { en, lonlat } = toEN(sensor)
  const edges = outlinePixels(outline, sensor, width, height)
  // Vertices beyond the horizon are clipped by the service somewhere far away and are not on the frame edge they
  // are listed on; they are the farthest ones. Fit the nearest points first and widen while the fit stays tight.
  let best = null
  for (const edgeHyp of edges.length ? edges : [[]]) {
    const edge = edgeHyp.map((v) => ({ ...v, w: 'outline' }))
  for (const g of gcpPixelHypotheses(rawGcps, width, height)) {
    const all = [...g.map((v) => ({ ...v, t: null, w: 'gcp' })), ...edge]
      .map((v) => { const [e, n] = en(v.lon, v.lat); return { ...v, e, n, d: Math.hypot(e, n) } })
      .filter((v) => v.d < 60000)
      .sort((a, b) => a.d - b.d)
    const sizes = [...new Set([1, 0.75, 0.5, 0.375, 0.25].map((f) => Math.max(Math.min(6, all.length), Math.ceil(all.length * f))))]
    for (const m of sizes) {
      const corr = all.slice(0, m)
      const fit = fitCamera(corr, width, height)
      if (!fit) continue
      const errs = corr.map((k, i) => (k.t ? Math.abs(fit.r[2 * i]) : Math.hypot(fit.r[2 * i], fit.r[2 * i + 1])))
      const sorted = [...errs].sort((a, b) => a - b)
      const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))]
      const cand = { fit, corr, errs, p90, total: all.length }
      const ys = corr.map((k) => k.y)
      const xs = corr.map((k) => k.x)
      const spread = Math.max(...ys) - Math.min(...ys) >= 0.15 * height && Math.max(...xs) - Math.min(...xs) >= 0.3 * width
      const tight = p90 < 0.015 * width && spread
      const better = !best || (tight && !best.tight) || (tight === best.tight && (tight ? corr.length > best.corr.length || (corr.length === best.corr.length && p90 < best.p90) : p90 < best.p90))
      if (better) best = { ...cand, tight }
      if (tight) break
    }
  }
  }
  let res
  if (!best) res = { error: `too few points (${openRing(outline)?.length ?? 0} outline vertices, ${(rawGcps || []).length} GCPs)` }
  else {
    const { fit, corr, errs, p90, total, tight } = best
    const [yaw, pitch, roll, lnF, lnH] = fit.p
    const deg = (v) => Math.round((v * 180) / Math.PI)
    const nG = corr.filter((k) => k.w === 'gcp').length
    const info = `heading ${(deg(yaw) + 360) % 360}, down ${deg(pitch)}, roll ${deg(roll)}, field of view ${deg(2 * Math.atan(width / 2 / Math.exp(lnF)))}, height ${Math.round(Math.exp(lnH))} m, fitted to the nearest ${corr.length} of ${total} points (${nG} GCPs) within ${Math.round(corr[corr.length - 1].d)} m, 90% within ${Math.round(p90)} px`
    res = tight && errs.length >= 4
      ? { info, toGround: (x, y) => { const g = cameraRay(fit.p, width, height, x, y); return g && lonlat(g[0], g[1]) } }
      : { error: `no consistent camera (${info})` }
  }
  if (cameraCache.size > 20) cameraCache.delete(cameraCache.keys().next().value)
  cameraCache.set(key, res)
  return res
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
  const sensor = sensorOf(layer, toWGS84)
  const gcps = layer.groundControlPoints
  if (Array.isArray(gcps) && gcps.length >= 3) {
    const g = gcpLookup(gcps, px, py, width, height, sensor)
    out.push({ method: 'ground control points', point: g.point, error: `pixel outside the grid [${g.info}]` })
  } else out.push({ method: 'ground control points', point: null, error: 'none' })
  const outline = geographic(t?.frameOutline, toWGS84)
  // Fitted lazily: pixelToGround only needs it when the methods above fail.
  out.push({
    method: 'fitted camera',
    resolve: () => {
      const cam = fittedCamera(Array.isArray(gcps) ? gcps : [], outline, sensor, width, height)
      return { point: cam.toGround ? cam.toGround(px, py) : null, error: cam.error ?? `pixel at or above the horizon [${cam.info}]`, info: cam.info }
    }
  })
  const ring = outline && outlineCorners(outline, sensor)
  if (!t?.frameOutline) out.push({ method: 'frame corners', point: null, error: 'no frame outline' })
  else if (!outline) out.push({ method: 'frame corners', point: null, error: `outline in wkid ${t.frameOutline.spatialReference?.wkid ?? 'none'} not convertible` })
  else if (!ring) out.push({ method: 'frame corners', point: null, error: `outline has ${outline.rings?.[0]?.length ?? 0} vertices and no clear corners` })
  else if (!width || !height) out.push({ method: 'frame corners', point: null, error: 'video size unknown' })
  else out.push({ method: 'frame corners', point: fromFrameCorners(outline, width, height, px, py, sensor), error: 'degenerate corners' })
  const corners = metadataCorners(layer)
  if (corners && width && height) {
    const H = homography([[0, 0], [width, 0], [width, height], [0, height]], corners)
    out.push({ method: 'frame corners (metadata)', point: H && applyHomography(H, px, py), error: 'degenerate corners' })
  } else out.push({ method: 'frame corners (metadata)', point: null, error: corners ? 'video size unknown' : 'no corner tags' })
  const center = geographic(t?.frameCenter, toWGS84)
  const metaCenter = [meta(layer, 90051), meta(layer, 90050)]
  if (!isLonLat(...metaCenter)) metaCenter.splice(0, 2, meta(layer, 10024), meta(layer, 10023))
  out.push({ method: 'frame center (approximate)', point: center ? [center.x, center.y] : null, error: 'no frame center' })
  out.push({ method: 'frame center tags (approximate)', point: isLonLat(...metaCenter) ? metaCenter : null, error: 'no frame center tags' })
  const pts = openRing(outline)
  out.push({
    method: 'frame footprint (approximate)',
    point: pts?.length >= 3 ? [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length] : null,
    error: 'no frame outline'
  })
  const tags = [...(layer.metadata?.keys?.() ?? [])].map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const spans = []
  for (const k of tags) { const s = spans[spans.length - 1]; if (s && k === s[1] + 1) s[1] = k; else spans.push([k, k]) }
  const ringPts = openRing(outline) || []
  const ringD = sensor && ringPts.length ? ringPts.map(([lon, lat]) => metersBetween(sensor, { lon, lat })) : []
  const km = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`)
  const extras = [
    ringD.length ? `outline ${ringPts.length} vertices ${km(Math.min(...ringD))}..${km(Math.max(...ringD))} from the drone` : '',
    tags.length ? `tags ${spans.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(',')}` : ''
  ].filter(Boolean).join('; ')
  return { candidates: out, sensor, limit: rangeLimit(sensor, outline), extras }
}

// toWGS84(geometry) must return the geometry in WGS84 (geographic) coordinates.
export function pixelToGround (layer, px, py, toWGS84, size) {
  const { candidates, sensor, limit } = groundCandidates(layer, px, py, toWGS84, size)
  for (const c of candidates) {
    if (c.resolve) Object.assign(c, c.resolve())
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
  const { candidates, sensor, limit, extras } = groundCandidates(layer, px, py, toWGS84, size)
  const dist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`)
  const parts = candidates.map((c) => {
    if (c.resolve) Object.assign(c, c.resolve())
    const p = c.point
    if (!p || !isLonLat(p[0], p[1])) return `${c.method}: ${c.error}`
    return sensor ? `${c.method}: ${dist(metersBetween(sensor, { lon: p[0], lat: p[1] }))} from the drone${c.info ? ` [${c.info}]` : ''}` : `${c.method}: no drone position`
  })
  return `no method gave a position within ${dist(limit)} of the drone${sensor ? '' : ' (drone position unknown)'} (${parts.join('; ')})${extras ? ` | ${extras}` : ''}`
}

// Approximate ground distance in metres between two lon/lat points.
export function metersBetween (a, b) {
  const k = Math.PI / 180
  const x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k)
  const y = (b.lat - a.lat) * k
  return Math.hypot(x, y) * 6371008.8
}
