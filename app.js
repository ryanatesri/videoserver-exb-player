import { createFlights } from './flights.js?v=20261211f'
import { createDebris } from './debris.js?v=20261211f'

const params = new URLSearchParams(location.search)
const cfg = { ...window.PLAYER_CONFIG }
for (const key of Object.keys(cfg)) {
  if (!params.has(key)) continue
  const value = params.get(key)
  if (typeof cfg[key] === 'boolean') cfg[key] = value !== 'false'
  else if (typeof cfg[key] === 'number') cfg[key] = value === '' || isNaN(Number(value)) ? cfg[key] : Number(value)
  else cfg[key] = value
}
const portalUrl = String(cfg.portalUrl || '').replace(/\/+$/, '')

const mapEl = document.getElementById('map')
const host = document.getElementById('player-host')
const message = document.getElementById('message')
const messageText = document.getElementById('message-text')
const signInButton = document.getElementById('signin')
const telemetryList = document.getElementById('telemetry-list')
const zoomButton = document.getElementById('zoom-to-video')

const showMessage = (text, { error = false, button = null } = {}) => {
  messageText.textContent = text
  message.classList.toggle('error', error)
  message.hidden = false
  signInButton.hidden = !button
  if (button) signInButton.textContent = button
}

// ---- side panel tabs ----
const debrisEnabled = cfg.debrisReview && !!cfg.detectionsLayerUrl
document.querySelector('[data-tab="debris"]').hidden = !debrisEnabled
function showTab (name) {
  for (const b of document.querySelectorAll('#tabs [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name))
  for (const p of document.querySelectorAll('#panels > section')) p.hidden = p.id !== `tab-${name}`
}
for (const b of document.querySelectorAll('#tabs [data-tab]')) b.addEventListener('click', () => showTab(b.dataset.tab))

// ---- telemetry ----
const num = (v, digits, unit = '') => (typeof v === 'number' && isFinite(v) ? `${v.toFixed(digits)}${unit}` : null)
const TELEMETRY_FIELDS = [
  { tag: 10010, label: 'Platform', format: (v) => (v == null ? null : String(v)) },
  { tag: 10002, label: 'Time', format: (v) => (typeof v === 'number' ? new Date(v / 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : null) },
  { tag: 10013, label: 'Sensor latitude', format: (v) => num(v, 6, '°') },
  { tag: 10014, label: 'Sensor longitude', format: (v) => num(v, 6, '°') },
  { tag: 10015, label: 'Sensor altitude', format: (v) => num(v, 1, ' m') },
  { tag: 10005, label: 'Platform heading', format: (v) => num(v, 1, '°') },
  { tag: 10056, label: 'Ground speed', format: (v) => num(v, 0, ' m/s') },
  { tag: 10016, label: 'Horizontal field of view', format: (v) => num(v, 1, '°') }
]
const definitionRows = (rows) => rows.flatMap((r) => {
  const dt = document.createElement('dt')
  dt.textContent = r.label
  const dd = document.createElement('dd')
  dd.textContent = r.value
  return [dt, dd]
})
const renderTelemetry = (metadata) => {
  if (!metadata?.size) return
  const rows = TELEMETRY_FIELDS
    .map((f) => ({ label: f.label, value: f.format(metadata.get(f.tag)?.value) }))
    .filter((r) => r.value != null)
  if (rows.length) telemetryList.replaceChildren(...definitionRows(rows))
}

const [VideoLayer, esriId, OAuthInfo, reactiveUtils, projectModule, FeatureLayer, GraphicsLayer, Graphic, Point, webMercatorUtils, esriRequest, SpatialReference] = await $arcgis.import([
  '@arcgis/core/layers/VideoLayer.js',
  '@arcgis/core/identity/IdentityManager.js',
  '@arcgis/core/identity/OAuthInfo.js',
  '@arcgis/core/core/reactiveUtils.js',
  '@arcgis/core/geometry/operators/projectOperator.js',
  '@arcgis/core/layers/FeatureLayer.js',
  '@arcgis/core/layers/GraphicsLayer.js',
  '@arcgis/core/Graphic.js',
  '@arcgis/core/geometry/Point.js',
  '@arcgis/core/geometry/support/webMercatorUtils.js',
  '@arcgis/core/request.js',
  '@arcgis/core/geometry/SpatialReference.js'
])
const projectOperator = projectModule.default ?? projectModule
const modules = { VideoLayer, esriId, OAuthInfo, reactiveUtils, FeatureLayer, GraphicsLayer, Graphic, Point, webMercatorUtils, esriRequest: esriRequest.default ?? esriRequest }

// goTo only converts between WGS84 and Web Mercator itself; project anything else first.
async function toViewSR (geometry) {
  const viewSR = mapEl.view?.spatialReference
  const sr = geometry?.spatialReference
  if (!geometry || !viewSR || !sr || sr.equals(viewSR) || sr.isWGS84 || sr.isWebMercator) return geometry
  if (!projectOperator.isLoaded()) await projectOperator.load()
  return projectOperator.execute(geometry, viewSR)
}

// Synchronous; projectOperator is loaded at start for anything that is neither WGS84 nor Web Mercator.
function toWGS84 (geometry) {
  const sr = geometry?.spatialReference
  if (!geometry || !sr) return null
  if (sr.isWGS84) return geometry
  if (sr.isWebMercator) return webMercatorUtils.webMercatorToGeographic(geometry)
  return projectOperator.isLoaded() ? projectOperator.execute(geometry, SpatialReference.WGS84) : null
}

// Frame footprint first, then the sensor, then the service extent. In Follow sensor mode: close to the drone.
async function zoomToVideo (layer) {
  if (!layer) return
  if (player?.followingMode === 'follow-sensor' && await zoomToSensor(layer)) return
  const t = layer.telemetry
  const footprint = t?.frameOutline
  const point = t?.sensorLocation ?? t?.frameCenter
  try {
    if (footprint?.extent) return await mapEl.goTo((await toViewSR(footprint)).extent.clone().expand(1.6))
    if (point) return await mapEl.goTo({ target: await toViewSR(point), scale: 4000 })
    const extent = layer.initialExtent ?? layer.fullExtent
    if (extent) return await mapEl.goTo((await toViewSR(extent)).clone().expand(1.2))
  } catch { /* interrupted by the user or by following mode */ }
}

async function zoomToSensor (layer) {
  const sensor = layer?.telemetry?.sensorLocation
  if (!sensor) return false
  holdFollow(1500)
  try {
    await mapEl.goTo({ target: await toViewSR(sensor), scale: Number(cfg.sensorZoomScale) || 1900 }, { duration: 800 })
  } catch { /* interrupted */ }
  return true
}

// Switching the player to Follow sensor zooms in close to the drone; following then keeps that scale.
let lastFollowingMode = null
function watchFollowingMode () {
  setInterval(() => {
    const mode = player?.followingMode ?? null
    if (mode === lastFollowingMode) return
    const entered = mode === 'follow-sensor' && lastFollowingMode != null
    lastFollowingMode = mode
    if (entered) zoomToSensor(flights?.active?.layer)
  }, 300)
}

// The video player follows the drone by calling view.goTo([sensor, frameCenter]) on every telemetry
// update, which refits the map (zooming back out) and cancels the user's own zooming. With followKeepsZoom
// the map only re-centres on the frame (or sensor), keeps the user's scale, and pauses while the user
// is navigating.
let followHoldUntil = 0
const holdFollow = (ms) => { followHoldUntil = Math.max(followHoldUntil, performance.now() + ms) }
function patchFollow (view) {
  const goTo = view.goTo.bind(view)
  let lastFollow = 0
  view.goTo = (target, options) => {
    const isFollow = Array.isArray(target) && target.length > 0 && target.every((g) => g?.type === 'point')
    const isRefit = target != null && target === flights?.active?.layer?.initialExtent
    if (!cfg.followKeepsZoom || (!isFollow && !isRefit)) return goTo(target, options)
    if (isRefit) return Promise.resolve()
    const now = performance.now()
    if (now < followHoldUntil || view.interacting || now - lastFollow < 250) return Promise.resolve()
    lastFollow = now
    return goTo({ center: target[target.length - 1] }, { duration: 200, easing: 'linear' }).catch(() => {})
  }
  // Wheel, pinch and drag pause following briefly so the user can zoom and look around.
  for (const name of ['mouse-wheel', 'drag', 'double-click', 'key-down']) view.on(name, () => holdFollow(name === 'drag' ? 2500 : 1500))
}

// With an OAuth client ID, sign-in happens in a popup on the Enterprise portal, so single sign-on
// (SAML / Entra) accounts work. The popup must be opened from a click, hence the button.
async function ensureSignedIn () {
  if (!cfg.appId || !portalUrl) return
  esriId.registerOAuthInfos([new OAuthInfo({
    appId: cfg.appId,
    portalUrl,
    popup: true,
    popupCallbackUrl: new URL('oauth-callback.html', location.href).href,
    flowType: 'auto'
  })])
  const sharing = `${portalUrl}/sharing`
  try {
    await esriId.checkSignInStatus(sharing)
    return
  } catch { /* not signed in yet */ }
  const portalHost = new URL(portalUrl).host
  showMessage(`This video is secured. Sign in to ${portalHost} to play it.`, { button: `Sign in to ${portalHost}` })
  await new Promise((resolve) => {
    signInButton.onclick = async () => {
      try {
        await esriId.getCredential(sharing, { oAuthPopupConfirmation: false })
        resolve()
      } catch (e) {
        showMessage(`Sign-in did not complete (${e?.message ?? e}). Try again.`, { error: true, button: `Sign in to ${portalHost}` })
      }
    }
  })
}

// ---- the player shows one flight at a time ----
let player = null
let handles = []
let autoplayPending = cfg.autoplay
async function showInPlayer (layer) {
  for (const h of handles) h.remove()
  handles = []
  player?.remove()
  player = document.createElement('arcgis-video-player')
  player.referenceElement = mapEl
  player.followingMode = cfg.followingMode
  player.showFullscreenToggle = true
  player.layer = layer
  host.appendChild(player)
  message.hidden = true
  zoomButton.hidden = false
  document.title = layer.title || document.title
  telemetryList.replaceChildren(...definitionRows([{ label: 'Status', value: 'Play the video to see telemetry.' }]))
  handles.push(reactiveUtils.watch(() => layer.metadata, renderTelemetry, { initial: true }))
  zoomToVideo(layer)
  // The service extent can be much larger than the flight, so zoom to the footprint once telemetry arrives.
  handles.push(reactiveUtils.when(() => layer.telemetry?.frameOutline || layer.telemetry?.sensorLocation, () => zoomToVideo(layer), { once: true }))
  if (autoplayPending) {
    autoplayPending = false
    handles.push(reactiveUtils.when(() => ['can-play', 'ready', 'data-loaded'].includes(layer.state), () => {
      layer.muted = true
      layer.play()
    }, { once: true }))
  }
  window.videoLayer = layer
}

// Basemap tiles stop at about 1:70 (level 23). Extra levels let the map keep zooming (the imagery
// is upsampled) so a small drone footprint can fill the map; snapping off allows any scale.
function allowCloserZoom (view) {
  const extra = Number(cfg.extraZoomLevels) || 0
  const lods = view.constraints.effectiveLODs
  if (!extra || !lods?.length) return
  const all = lods.map((l) => ({ level: l.level, levelValue: l.levelValue, resolution: l.resolution, scale: l.scale }))
  const last = all[all.length - 1]
  for (let i = 1; i <= extra; i++) {
    all.push({ level: last.level + i, levelValue: String(last.level + i), resolution: last.resolution / 2 ** i, scale: last.scale / 2 ** i })
  }
  view.constraints = { lods: all, snapToZoom: false }
}

let flights = null
async function start () {
  await mapEl.viewOnReady()
  patchFollow(mapEl.view)
  reactiveUtils.when(() => mapEl.view.constraints.effectiveLODs?.length, () => allowCloserZoom(mapEl.view), { once: true, initial: true })
  projectOperator.load().catch(() => {})
  if (!cfg.videoLayerUrl) {
    showMessage('No video layer URL is configured.', { error: true })
    return
  }
  await ensureSignedIn()
  showMessage('Loading video…')
  const ctx = { cfg, portalUrl, mapEl, modules, toViewSR, toWGS84, zoomToVideo, showInPlayer, showTab, holdFollow }
  flights = createFlights(ctx)
  ctx.flights = flights
  zoomButton.addEventListener('click', () => zoomToVideo(flights.active?.layer))
  if (debrisEnabled) window.debris = createDebris(ctx)
  const first = await flights.start()
  if (!flights.active) showMessage(first?.error ?? 'The video layer could not be loaded.', { error: true })
  window.flights = flights
  watchFollowingMode()
  window.zoomToVideo = () => zoomToVideo(flights.active?.layer)
}

start().catch((e) => showMessage(`Something went wrong: ${e?.message ?? e}`, { error: true }))
