// Video pixel -> ground (WGS84 lon/lat). Prefers the service's ground control point grid, then a
// homography from the four frame corners, then the frame center.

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

// toWGS84(geometry) must return the geometry in WGS84 (geographic) coordinates.
export function pixelToGround (layer, px, py, toWGS84) {
  const viaGcp = fromGroundControlPoints(layer.groundControlPoints, px, py)
  if (viaGcp) return { lon: viaGcp[0], lat: viaGcp[1], method: 'ground control points' }
  const t = layer.telemetry
  const width = layer.videoWidth
  const height = layer.videoHeight
  if (t?.frameOutline && width && height) {
    const outline = toWGS84(t.frameOutline)
    const p = outline && fromFrameCorners(outline, width, height, px, py)
    if (p && isFinite(p[0]) && isFinite(p[1])) return { lon: p[0], lat: p[1], method: 'frame corners' }
  }
  const center = t?.frameCenter ? toWGS84(t.frameCenter) : null
  if (center) return { lon: center.x, lat: center.y, method: 'frame center' }
  return null
}

// Approximate ground distance in metres between two lon/lat points.
export function metersBetween (a, b) {
  const k = Math.PI / 180
  const x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k)
  const y = (b.lat - a.lat) * k
  return Math.hypot(x, y) * 6371008.8
}
