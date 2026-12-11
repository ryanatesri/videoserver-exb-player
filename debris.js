// Debris detection and human review. A computer-vision model proposes candidates in drone video frames;
// they are saved to the Drone Debris Detections layer as Pending. A reviewer confirms or rejects each one;
// a confirmed candidate becomes a feature in the Debris Assessments layer (the Assess tab of the EDM app).
import { loadDetector, detect, MODELS } from './detector.js?v=20261211f'
import { pixelToGround, whyNoGround, metersBetween } from './geo.js?v=20261211f'

const DEBRIS_TYPES = ['Chemical Biological Radiological Nuclear', 'Construction and Demolition', 'Electronics', 'Hazardous Limbs Trees Stumps', 'Hazardous Waste', 'Household Hazardous Waste', 'Infectious', 'Mixed', 'Other', 'Personal Property Household Items', 'Putrescent', 'Soil Mud Sand', 'Vegetative', 'Vehicles and Vessels', 'White Goods']
const TYPE_RULES = [
  [/tree|branch|limb|log|driftwood|brush|stump|vegetat|leaves/i, 'Vegetative'],
  [/roof|construction|lumber|drywall|shingle|concrete|brick|demolition/i, 'Construction and Demolition'],
  [/car|truck|vehicle|boat|vessel|trailer/i, 'Vehicles and Vessels'],
  [/appliance|refrigerator|washer|dryer|stove|freezer/i, 'White Goods'],
  [/mud|sand|soil|sediment/i, 'Soil Mud Sand'],
  [/furniture|mattress|couch|sofa|household/i, 'Personal Property Household Items'],
  [/electronic|television|computer/i, 'Electronics'],
  [/drum|barrel|propane|paint|chemical/i, 'Household Hazardous Waste'],
  [/tire/i, 'Other']
]
export const debrisTypeFor = (label) => TYPE_RULES.find(([re]) => re.test(label))?.[1] ?? 'Mixed'

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c != null))
  return node
}
const fmtTime = (s) => {
  if (typeof s !== 'number' || !isFinite(s)) return '–'
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`
}
const sqlString = (s) => `'${String(s).replace(/'/g, "''")}'`
const cut = (s, n) => (s == null ? null : String(s).slice(0, n))

export function createDebris (ctx) {
  const { cfg, mapEl, modules, toWGS84, flights } = ctx
  const { FeatureLayer, Graphic, Point, webMercatorUtils, esriId, OAuthInfo, reactiveUtils } = modules
  const $ = (id) => document.getElementById(id)
  const ui = {
    signinRow: $('agol-signin-row'), signin: $('agol-signin'), user: $('agol-user'),
    detect: $('detect-frame'), scan: $('scan-flight'), status: $('detector-status'),
    model: $('det-model'), queries: $('det-queries'), threshold: $('det-threshold'), interval: $('det-interval'), modelNote: $('det-model-note'),
    filter: $('det-filter'), thisFlight: $('det-this-flight'), refresh: $('det-refresh'), counts: $('det-counts'), list: $('det-list')
  }

  const agolPortal = String(cfg.agolPortalUrl || '').replace(/\/+$/, '')
  const sharing = `${agolPortal}/sharing`
  let credential = null
  let detectionsLayer = null
  let assessmentsLayer = null
  let detectionsView = null
  let highlight = null
  let records = []
  let attachments = {}
  let selectedOid = null
  let scanning = false
  let busy = false
  let known = []
  let knownFor = null
  let debrisTypes = DEBRIS_TYPES

  const setStatus = (text, kind = '') => { ui.status.textContent = text; ui.status.className = `status ${kind}` }
  const oidField = () => detectionsLayer?.objectIdField || 'OBJECTID'
  const withToken = (url) => (credential && !/[?&]token=/.test(url) ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(credential.token)}` : url)
  // Assessments already created per detection, so a retry after a failed detection update does not add a duplicate.
  const createdAssessments = new Map()

  // ---- settings ----
  for (const [id, m] of Object.entries(MODELS)) ui.model.append(el('option', { value: id, textContent: m.name }))
  if (!MODELS[cfg.detectionModel]) ui.model.append(el('option', { value: cfg.detectionModel, textContent: cfg.detectionModel }))
  ui.model.value = cfg.detectionModel
  ui.queries.value = cfg.detectionQueries
  const defaultThreshold = (model) => MODELS[model]?.threshold ?? 0.15
  ui.threshold.value = cfg.detectionThreshold === '' || cfg.detectionThreshold == null ? defaultThreshold(ui.model.value) : cfg.detectionThreshold
  ui.interval.value = cfg.scanInterval
  const showModelNote = () => { ui.modelNote.textContent = MODELS[ui.model.value]?.note ?? '' }
  showModelNote()
  ui.model.addEventListener('change', () => { ui.threshold.value = defaultThreshold(ui.model.value); showModelNote() })
  const queries = () => ui.queries.value.split(',').map((s) => s.trim()).filter(Boolean)

  // ---- ArcGIS Online sign-in ----
  if (cfg.agolAppId && agolPortal) {
    esriId.registerOAuthInfos([new OAuthInfo({
      appId: cfg.agolAppId,
      portalUrl: agolPortal,
      popup: true,
      popupCallbackUrl: new URL('oauth-callback.html', location.href).href,
      flowType: 'auto'
    })])
  }

  async function onSignedIn (cred) {
    credential = cred
    // Hosted feature services live on services*.arcgis.com, not on the org's portal host. Their token is a copy of the
    // portal credential's, so copy it again whenever the SDK refreshes the portal token (it expires every ~30 min).
    const servers = new Set([cfg.detectionsLayerUrl, cfg.assessmentsLayerUrl].filter(Boolean).map((u) => `${u.split('/rest/services')[0]}/rest/services`))
    const registerServers = () => { for (const server of servers) esriId.registerToken({ server, token: cred.token, expires: cred.expires, userId: cred.userId, ssl: true }) }
    registerServers()
    cred.on?.('token-change', registerServers)
    detectionsLayer = new FeatureLayer({ url: cfg.detectionsLayerUrl, title: 'Debris detections (review)', outFields: ['*'], popupEnabled: false })
    try {
      await detectionsLayer.load()
    } catch (e) {
      detectionsLayer = null
      throw new Error(`Signed in as ${cred.userId}, but the Drone Debris Detections layer could not be opened (${e?.message ?? e}). Ask the owner to share it with you.`)
    }
    ui.signinRow.hidden = true
    ui.user.textContent = `Signed in to ArcGIS Online as ${cred.userId}`
    ui.user.hidden = false
    if (cfg.assessmentsLayerUrl) {
      assessmentsLayer = new FeatureLayer({ url: cfg.assessmentsLayerUrl, title: 'Debris assessments', outFields: ['*'] })
      try {
        await assessmentsLayer.load()
        assessmentsLayer.popupTemplate = assessmentsLayer.createPopupTemplate()
        const domain = assessmentsLayer.fields.find((f) => f.name === 'type')?.domain
        if (domain?.codedValues?.length) debrisTypes = domain.codedValues.map((c) => c.code)
        mapEl.map.add(assessmentsLayer)
      } catch (e) {
        setStatus(`The Debris Assessments layer could not be loaded: ${e?.message ?? e}`, 'error')
        assessmentsLayer = null
      }
    }
    mapEl.map.add(detectionsLayer)
    detectionsView = await mapEl.view.whenLayerView(detectionsLayer)
    ui.detect.disabled = false
    ui.scan.disabled = false
    await refresh()
  }

  async function signIn () {
    let cred
    try {
      cred = await esriId.getCredential(sharing, { oAuthPopupConfirmation: false })
    } catch (e) {
      setStatus(`ArcGIS Online sign-in did not complete: ${e?.message ?? e}`, 'error')
      return
    }
    await onSignedIn(cred).catch((e) => setStatus(e?.message ?? String(e), 'error'))
  }
  ui.signin.addEventListener('click', signIn)
  esriId.checkSignInStatus(sharing).then(
    (cred) => onSignedIn(cred).catch((e) => setStatus(e?.message ?? String(e), 'error')),
    () => { /* not signed in yet: use the button */ })

  // ---- geometry helpers ----
  const toLayerPoint = (lon, lat, layer) => {
    const p = new Point({ x: lon, y: lat, spatialReference: { wkid: 4326 } })
    return layer?.spatialReference?.isWebMercator ? webMercatorUtils.geographicToWebMercator(p) : p
  }

  async function loadKnown (flight) {
    if (!detectionsLayer || !flight) return
    knownFor = flight.url
    const fs = await detectionsLayer.queryFeatures({
      where: `videolayerurl = ${sqlString(flight.url)}`, outFields: ['debristype'], returnGeometry: true, outSpatialReference: { wkid: 4326 }, num: 2000
    })
    known = fs.features.map((f) => ({ lon: f.geometry.x, lat: f.geometry.y, type: f.attributes.debristype }))
  }

  // ---- frame capture and detection ----
  function captureFrame (layer) {
    const video = layer.videoElement
    if (!video || video.readyState < 2 || !video.videoWidth) throw new Error('No video frame is showing yet. Play the video (or seek), then try again.')
    const canvas = el('canvas', { width: video.videoWidth, height: video.videoHeight })
    const g = canvas.getContext('2d', { willReadFrequently: true })
    g.drawImage(video, 0, 0, canvas.width, canvas.height)
    try { g.getImageData(0, 0, 1, 1) } catch { throw new Error('This browser is not allowed to read frames from the video server (CORS).') }
    return canvas
  }

  function snapshot (canvas, d) {
    const scale = Math.min(1, 1280 / canvas.width)
    const c = el('canvas', { width: Math.round(canvas.width * scale), height: Math.round(canvas.height * scale) })
    const g = c.getContext('2d')
    g.drawImage(canvas, 0, 0, c.width, c.height)
    const b = d.box
    const line = Math.max(2, Math.round(c.width / 300))
    g.lineWidth = line
    g.strokeStyle = '#ffb000'
    g.strokeRect(b.xmin * scale, b.ymin * scale, (b.xmax - b.xmin) * scale, (b.ymax - b.ymin) * scale)
    const text = `${d.label} ${(d.score * 100).toFixed(0)}%`
    g.font = `bold ${Math.max(12, Math.round(c.width / 55))}px sans-serif`
    const tw = g.measureText(text).width
    const th = Math.max(16, Math.round(c.width / 40))
    const ty = b.ymin * scale > th ? b.ymin * scale - th : b.ymax * scale
    g.fillStyle = '#ffb000'
    g.fillRect(b.xmin * scale - line / 2, ty, tw + 8, th)
    g.fillStyle = '#000'
    g.textBaseline = 'middle'
    g.fillText(text, b.xmin * scale + 4, ty + th / 2)
    return new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.85))
  }

  async function addAttachment (layer, objectId, blob, name) {
    const form = new FormData()
    form.append('attachment', blob, name)
    const result = await layer.addAttachment(new Graphic({ attributes: { [layer.objectIdField]: objectId } }), form)
    if (result?.error) throw result.error
  }

  async function getDetector () {
    const model = ui.model.value
    return loadDetector(model, {
      device: cfg.detectionDevice || 'auto',
      onProgress: (p, total, device) => setStatus(`Downloading the detection model for ${device === 'webgpu' ? 'the GPU' : 'the CPU'}: ${(p * 100).toFixed(0)}% of ${(total / 1e6).toFixed(0)} MB (first time only)…`)
    })
  }

  async function detectFrame ({ fromScan = false } = {}) {
    const flight = flights.active
    const layer = flight?.layer
    if (!layer) throw new Error('No flight is in the player.')
    if (!fromScan) { layer.pause(); await primeTelemetry(layer) }
    const canvas = captureFrame(layer)
    const videotime = layer.currentTime
    const frameUs = layer.metadata?.get?.(10002)?.value
    if (knownFor !== flight.url) await loadKnown(flight)
    if (!fromScan) setStatus('Loading the detection model…')
    const detector = await getDetector()
    if (!fromScan) setStatus(`Looking for debris (${detector.device === 'webgpu' ? 'GPU' : 'CPU'})…`)
    const found = await detect(detector, canvas, queries(), { threshold: Number(ui.threshold.value) || defaultThreshold(ui.model.value), maxResults: 8 })
    const sx = (layer.videoWidth || canvas.width) / canvas.width
    const sy = (layer.videoHeight || canvas.height) / canvas.height
    const dedupe = Number(cfg.dedupeMeters) || 0
    let added = 0
    let duplicates = 0
    let unplaced = 0
    let unplacedWhy = null
    const size = { width: layer.videoWidth || canvas.width, height: layer.videoHeight || canvas.height }
    for (const d of found) {
      const cx = ((d.box.xmin + d.box.xmax) / 2) * sx
      const cy = ((d.box.ymin + d.box.ymax) / 2) * sy
      const ground = pixelToGround(layer, cx, cy, toWGS84, size)
      if (!ground) { unplaced++; unplacedWhy = whyNoGround(layer, toWGS84, cx, cy, size); continue }
      const type = debrisTypeFor(d.label)
      if (dedupe && known.some((k) => k.type === type && metersBetween(k, ground) < dedupe)) { duplicates++; continue }
      const blob = await snapshot(canvas, d)
      const box = [d.box.xmin * sx, d.box.ymin * sy, (d.box.xmax - d.box.xmin) * sx, (d.box.ymax - d.box.ymin) * sy].map(Math.round)
      const attributes = {
        status: 'Pending',
        label: cut(d.label, 100),
        score: Math.round(d.score * 1000) / 1000,
        model: cut(`${detector.model.split('/').pop()} (${detector.device})`, 100),
        flight: cut(flight.title, 255),
        videolayerurl: cut(flight.url, 500),
        videotime: Math.round(videotime * 100) / 100,
        frametime: typeof frameUs === 'number' ? Math.round(frameUs / 1000) : null,
        bbox: box.join(','),
        debristype: type,
        notes: cut(`Located by ${ground.method}.`, 2000),
        incidentid: cut(cfg.incidentId, 30)
      }
      const result = await detectionsLayer.applyEdits({ addFeatures: [new Graphic({ geometry: toLayerPoint(ground.lon, ground.lat, detectionsLayer), attributes })] })
      const r = result.addFeatureResults?.[0]
      if (!r || r.error) throw new Error(`Saving the candidate failed: ${r?.error?.message ?? 'no result'}`)
      try { await addAttachment(detectionsLayer, r.objectId, blob, `detection-${r.objectId}.jpg`) } catch (e) { console.warn('Snapshot not attached', e) }
      known.push({ ...ground, type })
      added++
    }
    if (unplacedWhy) {
      const sm = layer.controller?.sensorModel ?? layer._controller?.sensorModel
      console.warn(`Debris detections not placed at ${fmtTime(videotime)}: ${unplacedWhy}`, {
        size,
        videoWidth: layer.videoWidth,
        sensorModelTransforms: sm?.metadataSupportsTransforms,
        frameOutline: layer.telemetry?.frameOutline?.toJSON?.(),
        frameCenter: layer.telemetry?.frameCenter?.toJSON?.(),
        sensorLocation: layer.telemetry?.sensorLocation?.toJSON?.(),
        groundControlPoints: (layer.groundControlPoints || []).map((g) => g && { x: g.x, y: g.y, lat: g.lat, lon: g.lon }),
        metadata: Object.fromEntries([...(layer.metadata?.entries?.() ?? [])].map(([k, v]) => [k, v?.value ?? v]))
      })
    }
    return { found: found.length, added, duplicates, unplaced, unplacedWhy, device: detector.device }
  }

  const summary = (r) => {
    const parts = [`${r.added} new candidate${r.added === 1 ? '' : 's'} saved for review`]
    if (r.duplicates) parts.push(`${r.duplicates} already found nearby`)
    if (r.unplaced) parts.push(`${r.unplaced} could not be placed on the map${r.unplacedWhy ? ` because ${r.unplacedWhy}` : ''}`)
    return parts.join(', ')
  }

  ui.detect.addEventListener('click', async () => {
    if (busy) return
    busy = true
    ui.detect.disabled = true
    try {
      const r = await detectFrame()
      setStatus(r.found ? `${summary(r)}.` : 'No debris found in this frame. Try another frame, or lower the minimum confidence.', r.added ? 'ok' : '')
      if (r.added) { ui.filter.value = 'Pending'; await refresh() }
    } catch (e) {
      setStatus(e?.message ?? String(e), 'error')
    } finally {
      busy = false
      ui.detect.disabled = false
    }
  })

  // Seek, then wait for the frame and its telemetry before reading them.
  async function seekTo (layer, t) {
    const video = layer.videoElement
    const before = layer.metadata
    const beforeTelemetry = layer.telemetry
    const seeked = new Promise((resolve) => {
      const done = () => { video?.removeEventListener('seeked', done); clearTimeout(timer); resolve() }
      const timer = setTimeout(done, 8000)
      video?.addEventListener('seeked', done)
    })
    layer.setCurrentTime(t)
    await seeked
    const until = Date.now() + 1500
    while (Date.now() < until && layer.metadata === before && layer.telemetry === beforeTelemetry) await new Promise((resolve) => setTimeout(resolve, 50))
    await new Promise((resolve) => requestAnimationFrame(() => resolve()))
  }

  const hasGroundData = (layer) => !!(layer.telemetry?.frameOutline || layer.telemetry?.frameCenter)

  // The video only decodes its telemetry (frame outline, frame center) once it has played. Play it briefly,
  // muted, until that arrives, then pause and return to where it was (or to `returnTo`).
  async function primeTelemetry (layer, returnTo = layer.currentTime || 0) {
    if (hasGroundData(layer)) return true
    setStatus('Starting the video to read its location data…')
    const video = layer.videoElement
    const muted = video?.muted
    if (video) video.muted = true
    try {
      await Promise.resolve(layer.play()).catch(() => {})
      const until = Date.now() + 15000
      while (Date.now() < until && !hasGroundData(layer)) await new Promise((resolve) => setTimeout(resolve, 100))
    } finally {
      try { layer.pause() } catch { /* already paused */ }
      if (video) video.muted = muted
    }
    await seekTo(layer, returnTo)
    return hasGroundData(layer)
  }

  ui.scan.addEventListener('click', async () => {
    if (scanning) { scanning = false; ui.scan.textContent = 'Stopping…'; return }
    if (busy) return
    const layer = flights.active?.layer
    if (!layer) return
    busy = true
    scanning = true
    ui.detect.disabled = true
    ui.scan.textContent = 'Stop scan'
    const step = Math.max(0.5, Number(ui.interval.value) || 2)
    const end = layer.duration || 0
    const totals = { found: 0, added: 0, duplicates: 0, unplaced: 0 }
    try {
      // At (or near) the end, scan the whole flight from the start.
      const start = (layer.currentTime || 0) >= end - step ? 0 : (layer.currentTime || 0)
      const primed = await primeTelemetry(layer, start)
      layer.pause()
      if (!primed) console.warn('Scan: no frame outline or frame center telemetry after playing the video; placement falls back to metadata.')
      setStatus('Loading the detection model…')
      await getDetector()
      for (let t = start; scanning && t <= end; t += step) {
        await seekTo(layer, t)
        const r = await detectFrame({ fromScan: true })
        for (const k of ['found', 'added', 'duplicates', 'unplaced']) totals[k] += r[k]
        if (r.unplacedWhy) totals.unplacedWhy = r.unplacedWhy
        setStatus(`Scanning ${fmtTime(t)} of ${fmtTime(end)}: ${summary(totals)}.`)
        if (r.added) refresh()
      }
      setStatus(`${scanning ? 'Scan finished' : 'Scan stopped'}: ${summary(totals)}.`, totals.added ? 'ok' : '')
    } catch (e) {
      setStatus(`Scan stopped: ${e?.message ?? e}`, 'error')
    } finally {
      scanning = false
      busy = false
      ui.detect.disabled = false
      ui.scan.textContent = 'Scan flight'
      ui.filter.value = 'Pending'
      refresh()
    }
  })

  // ---- review queue ----
  function whereClause () {
    const parts = []
    if (ui.filter.value !== 'All') parts.push(`status = ${sqlString(ui.filter.value)}`)
    if (ui.thisFlight.checked && flights.active) parts.push(`videolayerurl = ${sqlString(flights.active.url)}`)
    return parts.join(' AND ') || '1=1'
  }

  let refreshSeq = 0
  async function refresh () {
    if (!detectionsLayer) return
    const seq = ++refreshSeq
    const where = whereClause()
    detectionsLayer.definitionExpression = where === '1=1' ? null : where
    try {
      const flightWhere = ui.thisFlight.checked && flights.active ? `videolayerurl = ${sqlString(flights.active.url)}` : '1=1'
      const [fs, stats] = await Promise.all([
        detectionsLayer.queryFeatures({ where, outFields: ['*'], returnGeometry: true, outSpatialReference: { wkid: 4326 }, orderByFields: ['CreationDate DESC'], num: 200 }),
        detectionsLayer.queryFeatures({ where: flightWhere, outStatistics: [{ statisticType: 'count', onStatisticField: oidField(), outStatisticFieldName: 'n' }], groupByFieldsForStatistics: ['status'] })
      ])
      const oids = fs.features.map((f) => f.attributes[oidField()])
      const atts = oids.length ? await detectionsLayer.queryAttachments({ objectIds: oids }).catch(() => ({})) : {}
      if (seq !== refreshSeq) return
      records = fs.features
      attachments = atts
      const count = Object.fromEntries(stats.features.map((f) => [f.attributes.status, f.attributes.n]))
      ui.counts.textContent = ['Pending', 'Confirmed', 'Rejected'].map((s) => `${count[s] ?? 0} ${s.toLowerCase()}`).join(' · ')
      render()
    } catch (e) {
      ui.list.replaceChildren(el('div', { className: 'error', textContent: `Could not read detections: ${e?.message ?? e}` }))
    }
  }

  function render () {
    if (!records.length) {
      const hint = ui.filter.value === 'Pending' ? 'Nothing to review. Use "Find debris in this frame" or "Scan flight".' : 'No detections match.'
      ui.list.replaceChildren(el('div', { className: 'muted empty', textContent: hint }))
      return
    }
    ui.list.replaceChildren(...records.map(card))
  }

  function card (f) {
    const a = f.attributes
    const oid = a[oidField()]
    const att = attachments[oid]?.[0]
    const img = att
      ? el('img', { src: withToken(att.url), alt: `Frame with ${a.label}`, loading: 'lazy' })
      : el('div', { className: 'noimg', textContent: 'No image' })
    img.onclick = () => window.open(att ? withToken(att.url) : '', '_blank')
    const actions = el('div', { className: 'card-actions' })
    const button = (text, fn, cls = 'btn') => {
      const b = el('button', { type: 'button', className: cls, textContent: text })
      b.onclick = (e) => { e.stopPropagation(); fn(b) }
      actions.append(b)
      return b
    }
    button('Show', () => show(f))
    if (a.status === 'Pending') {
      button('Debris', () => openConfirm(f, node), 'btn confirm')
      button('Not debris', (b) => review(f, b, { status: 'Rejected' }), 'btn reject')
    } else if (a.status === 'Rejected') {
      button('Back to review', (b) => review(f, b, { status: 'Pending', reviewer: null, reviewedat: null }))
    }
    const reviewed = a.reviewer ? ` · ${a.status.toLowerCase()} by ${a.reviewer}` : ''
    const node = el('div', { className: `card ${String(a.status).toLowerCase()}${oid === selectedOid ? ' selected' : ''}`, id: `det-${oid}` },
      img,
      el('div', { className: 'card-body' },
        el('div', { className: 'card-title' },
          el('span', { textContent: a.label }),
          el('span', { className: 'score', textContent: `${Math.round((a.score ?? 0) * 100)}%` }),
          el('span', { className: `badge ${String(a.status).toLowerCase()}`, textContent: a.status })),
        el('div', { className: 'card-meta', textContent: `${a.debristype ?? 'Mixed'} · ${a.flight ?? ''} at ${fmtTime(a.videotime)}${reviewed}` }),
        actions))
    node.onclick = () => show(f)
    return node
  }

  async function show (f) {
    const a = f.attributes
    selectedOid = a[oidField()]
    for (const c of ui.list.querySelectorAll('.card.selected')) c.classList.remove('selected')
    document.getElementById(`det-${selectedOid}`)?.classList.add('selected')
    highlight?.remove()
    highlight = detectionsView?.highlight(selectedOid)
    const flight = flights.findByUrl(a.videolayerurl)
    if (flight && flight !== flights.active) await flights.activate(flight)
    const layer = flights.active?.layer
    if (layer && flight === flights.active && typeof a.videotime === 'number') {
      try { layer.pause(); layer.setCurrentTime(a.videotime) } catch { /* not ready yet */ }
    }
    ctx.holdFollow(4000)
    try { await mapEl.goTo({ target: f.geometry, scale: 800 }) } catch { /* interrupted */ }
  }

  async function review (f, buttonEl, changes) {
    buttonEl.disabled = true
    try {
      const attributes = { [oidField()]: f.attributes[oidField()], reviewer: credential?.userId ?? null, reviewedat: Date.now(), ...changes }
      const result = await detectionsLayer.applyEdits({ updateFeatures: [new Graphic({ attributes })] })
      const r = result.updateFeatureResults?.[0]
      if (!r || r.error) throw new Error(r?.error?.message ?? 'no result')
      await refresh()
    } catch (e) {
      buttonEl.disabled = false
      setStatus(`Could not update the detection: ${e?.message ?? e}`, 'error')
    }
  }

  function openConfirm (f, cardNode) {
    if (cardNode.querySelector('form')) return
    const a = f.attributes
    const select = (name, values, value) => {
      const s = el('select', { name }, ...values.map((v) => el('option', { value: v, textContent: v })))
      s.value = value
      return s
    }
    const form = el('form', { className: 'confirm-form' },
      el('label', {}, 'Debris type', select('type', debrisTypes, debrisTypes.includes(a.debristype) ? a.debristype : 'Mixed')),
      el('div', { className: 'form-row' },
        el('label', {}, 'Hazard', select('hazard', ['No', 'Yes'], 'No')),
        el('label', {}, 'Eligible', select('eligible', ['Yes', 'No'], 'Yes')),
        el('label', {}, 'Est. volume (CY)', el('input', { name: 'estvolume', type: 'number', min: 0, step: 0.5, placeholder: 'optional' }))),
      el('label', {}, 'Notes', el('textarea', { name: 'notes', rows: 2, placeholder: 'optional' })),
      el('div', { className: 'card-actions' },
        el('button', { type: 'submit', className: 'btn confirm', textContent: assessmentsLayer ? 'Add to debris assessments' : 'Confirm' }),
        el('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: (e) => { e.stopPropagation(); form.remove() } })))
    form.onclick = (e) => e.stopPropagation()
    form.onsubmit = async (e) => {
      e.preventDefault()
      const submit = form.querySelector('[type=submit]')
      submit.disabled = true
      submit.textContent = 'Saving…'
      try {
        await confirm(f, Object.fromEntries(new FormData(form)))
      } catch (err) {
        submit.disabled = false
        submit.textContent = 'Try again'
        setStatus(`Could not add the debris: ${err?.message ?? err}`, 'error')
      }
    }
    cardNode.querySelector('.card-body').append(form)
    form.querySelector('select').focus()
  }

  async function reverseGeocode (lon, lat) {
    const params = new URLSearchParams({ f: 'json', location: `${lon},${lat}`, forStorage: 'true', token: credential.token })
    const r = await fetch(`https://geocode-api.arcgis.com/arcgis/rest/services/World/GeocodeServer/reverseGeocode?${params}`)
    const data = await r.json()
    return data?.address?.LongLabel || data?.address?.Match_addr || null
  }

  async function confirm (f, form) {
    const a = f.attributes
    const oid = a[oidField()]
    const lon = f.geometry.x
    const lat = f.geometry.y
    let assessmentGuid = createdAssessments.get(oid) ?? null
    if (assessmentsLayer && !createdAssessments.has(oid)) {
      const address = await reverseGeocode(lon, lat).catch(() => null)
      const description = [
        `Found in drone video and confirmed by ${credential.userId} on ${new Date().toLocaleString()}.`,
        `Flight ${a.flight} at ${fmtTime(a.videotime)}; the model (${a.model}) saw "${a.label}" at ${Math.round((a.score ?? 0) * 100)}% confidence.`,
        form.notes ? `Notes: ${form.notes}` : ''
      ].filter(Boolean).join(' ')
      const attributes = {
        type: form.type,
        status: 'Assessed',
        hazard: form.hazard,
        eligible: form.eligible,
        estvolume: form.estvolume === '' ? null : Number(form.estvolume),
        lat: Math.round(lat * 1e6) / 1e6,
        long: Math.round(lon * 1e6) / 1e6,
        incidentid: cut(cfg.incidentId, 30),
        incidentnm: cut(cfg.incidentName, 255),
        description: cut(description, 5000),
        fulladdr: cut(address, 256)
      }
      const result = await assessmentsLayer.applyEdits({ addFeatures: [new Graphic({ geometry: toLayerPoint(lon, lat, assessmentsLayer), attributes })] })
      const r = result.addFeatureResults?.[0]
      if (!r || r.error) throw new Error(r?.error?.message ?? 'no result')
      assessmentGuid = r.globalId ?? null
      createdAssessments.set(oid, assessmentGuid)
      const att = attachments[oid]?.[0]
      if (att) {
        try {
          const blob = await (await fetch(withToken(att.url))).blob()
          await addAttachment(assessmentsLayer, r.objectId, blob, `drone-detection-${oid}.jpg`)
        } catch (e) { console.warn('Photo not copied to the assessment', e) }
      }
      assessmentsLayer.refresh()
    }
    const update = {
      [oidField()]: oid,
      status: 'Confirmed',
      debristype: form.type,
      notes: cut([a.notes, form.notes].filter(Boolean).join(' '), 2000),
      reviewer: credential?.userId ?? null,
      reviewedat: Date.now(),
      assessmentguid: assessmentGuid
    }
    const result = await detectionsLayer.applyEdits({ updateFeatures: [new Graphic({ attributes: update })] })
    const r = result.updateFeatureResults?.[0]
    if (!r || r.error) throw new Error(`The assessment was added but the detection was not updated: ${r?.error?.message ?? 'no result'}`)
    setStatus(assessmentsLayer ? `Added ${form.type} debris to Debris Assessments. It shows in the Assess tab.` : 'Confirmed.', 'ok')
    await refresh()
  }

  // Click a detection on the map to find its card.
  mapEl.view.on('click', async (event) => {
    if (!detectionsLayer) return
    const hit = await mapEl.view.hitTest(event, { include: [detectionsLayer] })
    const oid = hit.results[0]?.graphic?.attributes?.[oidField()]
    if (oid == null) return
    ctx.showTab('debris')
    let f = records.find((r) => r.attributes[oidField()] === oid)
    if (!f) {
      ui.filter.value = 'All'
      await refresh()
      f = records.find((r) => r.attributes[oidField()] === oid)
    }
    if (f) {
      document.getElementById(`det-${oid}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      show(f)
    }
  })

  ui.filter.addEventListener('change', refresh)
  ui.thisFlight.addEventListener('change', refresh)
  ui.refresh.addEventListener('click', refresh)
  flights.onChange(() => { known = []; knownFor = null; refresh() })

  return { refresh }
}
