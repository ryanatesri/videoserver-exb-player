const params = new URLSearchParams(location.search)
const cfg = { ...window.PLAYER_CONFIG }
for (const key of Object.keys(cfg)) {
  if (params.has(key)) cfg[key] = typeof cfg[key] === 'boolean' ? params.get(key) !== 'false' : params.get(key)
}
const portalUrl = String(cfg.portalUrl || '').replace(/\/+$/, '')

const mapEl = document.getElementById('map')
const host = document.getElementById('player-host')
const message = document.getElementById('message')
const messageText = document.getElementById('message-text')
const signInButton = document.getElementById('signin')
const telemetry = document.getElementById('telemetry')
const telemetryList = document.getElementById('telemetry-list')

const showMessage = (text, { error = false, button = null } = {}) => {
  messageText.textContent = text
  message.classList.toggle('error', error)
  message.hidden = false
  signInButton.hidden = !button
  if (button) signInButton.textContent = button
}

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

const renderTelemetry = (metadata) => {
  if (!metadata?.size) return
  const rows = TELEMETRY_FIELDS
    .map((f) => ({ label: f.label, value: f.format(metadata.get(f.tag)?.value) }))
    .filter((r) => r.value != null)
  if (!rows.length) return
  telemetryList.replaceChildren(...rows.flatMap((r) => {
    const dt = document.createElement('dt')
    dt.textContent = r.label
    const dd = document.createElement('dd')
    dd.textContent = r.value
    return [dt, dd]
  }))
}

const [VideoLayer, esriId, OAuthInfo, reactiveUtils] = await $arcgis.import([
  '@arcgis/core/layers/VideoLayer.js',
  '@arcgis/core/identity/IdentityManager.js',
  '@arcgis/core/identity/OAuthInfo.js',
  '@arcgis/core/core/reactiveUtils.js'
])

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

async function start () {
  await mapEl.viewOnReady()
  if (!cfg.videoLayerUrl) {
    showMessage('No video layer URL is configured.', { error: true })
    return
  }
  await ensureSignedIn()
  showMessage('Loading video…')

  const layer = new VideoLayer({
    url: cfg.videoLayerUrl,
    telemetryDisplay: { frameOutline: true, lineOfSight: true, sensorLocation: true, sensorTrail: true, frameCenter: false, frame: false }
  })
  try {
    await layer.load()
  } catch (e) {
    const details = e?.details?.httpStatus ? ` (HTTP ${e.details.httpStatus})` : ''
    showMessage(`The video layer could not be loaded${details}: ${e?.message ?? e}`, { error: true })
    return
  }
  mapEl.map.add(layer)
  document.title = layer.title || document.title

  const player = document.createElement('arcgis-video-player')
  player.referenceElement = mapEl
  player.followingMode = cfg.followingMode
  player.showFullscreenToggle = true
  player.layer = layer
  host.appendChild(player)
  message.hidden = true
  telemetry.hidden = false

  reactiveUtils.watch(() => layer.metadata, renderTelemetry, { initial: true })

  const extent = layer.initialExtent ?? layer.fullExtent
  if (extent) mapEl.goTo(extent.clone().expand(1.2)).catch(() => {})
  // The service extent can be much larger than the flight, so zoom to the sensor once playback starts.
  reactiveUtils.when(() => layer.playing && layer.telemetry?.sensorLocation, (location) => {
    mapEl.goTo({ target: location, scale: 6000 }).catch(() => {})
  }, { once: true })

  if (cfg.autoplay) {
    reactiveUtils.when(() => ['can-play', 'ready', 'data-loaded'].includes(layer.state), () => {
      layer.muted = true
      layer.play()
    }, { once: true })
  }
  window.videoLayer = layer
}

start().catch((e) => showMessage(`Something went wrong: ${e?.message ?? e}`, { error: true }))
