// Drone flights on the map: the configured flight plus any added by URL, portal item or by browsing the
// Video Server. One flight is active (in the player); the others are shown as labelled markers and areas.
const STORAGE_KEY = 'droneFlights.userFlights'
const TELEMETRY_DISPLAY = { frameOutline: true, lineOfSight: true, sensorLocation: true, sensorTrail: true, frameCenter: false, frame: false }

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c != null))
  return node
}
const keyOf = (url) => url.toLowerCase().replace(/\/+$/, '')
const titleFromUrl = (url) => decodeURIComponent(url.match(/services\/(.+?)\/VideoServer/i)?.[1] ?? url).split('/').pop().replace(/[_-]+/g, ' ')

export function createFlights (ctx) {
  const { cfg, portalUrl, mapEl, modules, toViewSR } = ctx
  const { VideoLayer, GraphicsLayer, Graphic, esriRequest } = modules
  const list = document.getElementById('flight-list')
  const addForm = document.getElementById('flight-add')
  const addInput = document.getElementById('flight-add-input')
  const addStatus = document.getElementById('flight-add-status')
  const browseButton = document.getElementById('flight-browse')
  const browseResults = document.getElementById('flight-browse-results')

  const flights = []
  let active = null
  const listeners = new Set()
  const markers = new GraphicsLayer({ title: 'Drone flights', listMode: 'hide' })
  mapEl.map.add(markers)

  const saveUserFlights = () => {
    const urls = flights.filter((f) => f.userAdded).map((f) => f.url)
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(urls)) } catch { /* private mode */ }
  }
  const loadUserFlights = () => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]').filter((u) => typeof u === 'string') } catch { return [] }
  }

  // Accepts a video layer URL, a VideoServer URL, or a portal item id / item page URL.
  async function resolveFlightUrl (input) {
    let s = String(input || '').trim()
    if (!s) throw new Error('Enter a video layer URL, a VideoServer URL or a portal item id.')
    const id = s.match(/[?&]id=([0-9a-f]{32})/i)?.[1] ?? (/^[0-9a-f]{32}$/i.test(s) ? s : null)
    if (id) {
      if (!portalUrl) throw new Error('No portal is configured to look up item ids.')
      const { data } = await esriRequest(`${portalUrl}/sharing/rest/content/items/${id}`, { query: { f: 'json' } })
      if (!data?.url) throw new Error(`Portal item ${id} has no service URL.`)
      if (data.type && !/video/i.test(data.type)) throw new Error(`Portal item ${id} is a ${data.type}, not a video layer.`)
      s = data.url
    }
    s = s.replace(/[?#].*$/, '').replace(/\/+$/, '')
    if (/\/VideoServer$/i.test(s)) s += '/0'
    if (!/^https:\/\/.+\/VideoServer\/\d+$/i.test(s)) throw new Error('That is not a Video Server video layer (…/VideoServer or …/VideoServer/0).')
    return s
  }

  async function drawMarker (flight) {
    markers.removeMany(flight.graphics ?? [])
    flight.graphics = []
    const raw = flight.layer?.fullExtent ?? flight.layer?.initialExtent
    if (!raw) return
    let extent
    try { extent = await toViewSR(raw) } catch { return }
    if (!extent?.center) return
    const isActive = flight === active
    const color = isActive ? [255, 170, 0] : [0, 200, 255]
    const attributes = { flightId: flight.id }
    // Service extents of long flights can span a region; only outline compact ones.
    const sizeMeters = Math.max(extent.width, extent.height) * (extent.spatialReference?.isGeographic ? 111000 : 1)
    if (sizeMeters < 50000) {
      flight.graphics.push(new Graphic({
        geometry: extent,
        symbol: { type: 'simple-fill', color: [...color, 0.08], outline: { color, width: 1.5, style: 'dash' } },
        attributes
      }))
    }
    flight.graphics.push(new Graphic({
      geometry: extent.center,
      symbol: { type: 'simple-marker', style: 'circle', size: isActive ? 14 : 11, color, outline: { color: [20, 20, 20], width: 1.5 } },
      attributes
    }))
    flight.graphics.push(new Graphic({
      geometry: extent.center,
      symbol: { type: 'text', text: flight.title, color: [255, 255, 255], haloColor: [0, 0, 0], haloSize: 1.5, yoffset: 12, font: { size: 10, weight: 'bold' } },
      attributes
    }))
    markers.addMany(flight.graphics)
  }

  function renderRow (flight) {
    const isActive = flight === active
    const status = flight.error ? el('div', { className: 'flight-error', textContent: flight.error }) : null
    const play = el('button', { type: 'button', className: 'btn primary', textContent: isActive ? 'In player' : 'Play', disabled: isActive || !!flight.error || !flight.layer })
    play.onclick = () => activate(flight)
    const zoom = el('button', { type: 'button', className: 'btn', textContent: 'Zoom', disabled: !flight.layer })
    zoom.onclick = () => isActive ? ctx.zoomToVideo(flight.layer) : zoomToFlight(flight)
    const remove = flight.userAdded ? el('button', { type: 'button', className: 'btn', textContent: 'Remove', title: 'Remove from this list' }) : null
    if (remove) remove.onclick = () => removeFlight(flight)
    const meta = flight.layer?.loaded ? flight.url.replace(/^https:\/\/([^/]+).*\/services\//, '$1 · ') : 'Loading…'
    const row = el('li', { className: `flight${isActive ? ' active' : ''}` },
      el('div', { className: 'flight-title', textContent: flight.title }),
      el('div', { className: 'flight-meta', textContent: flight.error ? flight.url : meta, title: flight.url }),
      status,
      el('div', { className: 'flight-actions' }, play, zoom, remove))
    flight.row?.replaceWith(row)
    flight.row = row
    return row
  }

  async function zoomToFlight (flight) {
    const extent = flight.layer?.fullExtent ?? flight.layer?.initialExtent
    if (!extent) return
    try { await mapEl.goTo((await toViewSR(extent)).clone().expand(1.2)) } catch { /* interrupted */ }
  }

  async function addFlight (url, { userAdded = false, activateIt = false } = {}) {
    const existing = flights.find((f) => keyOf(f.url) === keyOf(url))
    if (existing) {
      if (activateIt) await activate(existing)
      return existing
    }
    const flight = { id: `flight-${flights.length + 1}-${Date.now()}`, url, title: titleFromUrl(url), userAdded, layer: null, error: null }
    flights.push(flight)
    list.append(renderRow(flight))
    if (userAdded) saveUserFlights()
    const layer = new VideoLayer({ url, telemetryDisplay: { ...TELEMETRY_DISPLAY } })
    try {
      await layer.load()
      flight.layer = layer
      flight.title = layer.title || flight.title
    } catch (e) {
      const http = e?.details?.httpStatus ? ` (HTTP ${e.details.httpStatus})` : ''
      flight.error = `Could not load${http}: ${e?.message ?? e}`
    }
    renderRow(flight)
    await drawMarker(flight)
    if (activateIt && flight.layer) await activate(flight)
    return flight
  }

  function removeFlight (flight) {
    if (flight === active) return
    flights.splice(flights.indexOf(flight), 1)
    markers.removeMany(flight.graphics ?? [])
    flight.row?.remove()
    flight.layer?.destroy?.()
    saveUserFlights()
  }

  async function activate (flight) {
    if (!flight?.layer || flight === active) return
    const previous = active
    if (previous?.layer) {
      try { previous.layer.pause() } catch { /* not ready */ }
      mapEl.map.remove(previous.layer)
    }
    active = flight
    mapEl.map.add(flight.layer)
    await ctx.showInPlayer(flight.layer)
    for (const f of [previous, flight]) if (f) { renderRow(f); drawMarker(f) }
    for (const fn of listeners) fn(flight, previous)
  }

  // Click a flight marker or area on the map to put that flight in the player.
  mapEl.view.on('click', async (event) => {
    const hit = await mapEl.view.hitTest(event, { include: [markers] })
    const id = hit.results.find((r) => r.graphic?.attributes?.flightId)?.graphic.attributes.flightId
    const flight = id && flights.find((f) => f.id === id)
    if (flight && flight !== active) activate(flight)
  })

  addForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    addStatus.textContent = 'Adding…'
    addStatus.className = 'muted'
    try {
      const url = await resolveFlightUrl(addInput.value)
      const already = flights.find((f) => keyOf(f.url) === keyOf(url))
      const flight = await addFlight(url, { userAdded: true })
      if (flight.error) throw new Error(flight.error)
      addInput.value = ''
      addStatus.textContent = already ? `${flight.title} is already in the list.` : `Added ${flight.title}. Press Play to watch it.`
      zoomToFlight(flight)
    } catch (e) {
      addStatus.textContent = e?.message ?? String(e)
      addStatus.className = 'error'
    }
  })

  // Lists every VideoServer service in the server's services directory (root and one folder level).
  browseButton.addEventListener('click', async () => {
    const source = cfg.videoServerUrl || cfg.videoLayerUrl
    const root = String(source).split('/rest/services')[0]
    browseResults.replaceChildren(el('div', { className: 'muted', textContent: `Reading ${root}/rest/services…` }))
    try {
      const read = async (path) => (await esriRequest(`${root}/rest/services${path}`, { query: { f: 'json' } })).data
      const top = await read('')
      const folders = await Promise.all((top.folders || []).map((f) => read(`/${encodeURIComponent(f)}`).catch(() => ({ services: [] }))))
      // ArcGIS Server lists { name, type: 'VideoServer' }; Video Server's own directory lists { serviceName, serviceType: 'Video Service' }.
      const services = [top, ...folders].flatMap((d) => d.services || [])
        .map((s) => ({ name: s.name ?? s.serviceName, type: s.type ?? s.serviceType ?? '' }))
        .filter((s) => s.name && /^video\s?server$|^video service$/i.test(s.type))
      if (!services.length) {
        browseResults.replaceChildren(el('div', { className: 'muted', textContent: 'No video services found (or none you can see).' }))
        return
      }
      browseResults.replaceChildren(...services.sort((a, b) => a.name.localeCompare(b.name)).map((s) => {
        const url = `${root}/rest/services/${s.name}/VideoServer/0`
        const known = flights.some((f) => keyOf(f.url) === keyOf(url))
        const button = el('button', { type: 'button', className: 'btn', textContent: known ? 'On map' : 'Add', disabled: known })
        button.onclick = async () => {
          button.disabled = true
          button.textContent = 'Adding…'
          const flight = await addFlight(url, { userAdded: true })
          button.textContent = flight.error ? 'Failed' : 'On map'
          if (!flight.error) zoomToFlight(flight)
        }
        return el('div', { className: 'browse-row' }, el('span', { textContent: s.name.split('/').pop().replace(/[_-]+/g, ' ') }), button)
      }))
    } catch (e) {
      browseResults.replaceChildren(el('div', { className: 'error', textContent: `Could not read the services directory: ${e?.message ?? e}` }))
    }
  })

  async function start () {
    const first = await addFlight(cfg.videoLayerUrl, { activateIt: true })
    const configured = String(cfg.videoLayerUrls || '').split(',').map((s) => s.trim()).filter(Boolean)
    for (const input of configured) {
      try { await addFlight(await resolveFlightUrl(input)) } catch (e) { console.warn('Flight', input, e) }
    }
    for (const url of loadUserFlights()) await addFlight(url, { userAdded: true })
    return first
  }

  return {
    start,
    activate,
    get active () { return active },
    get all () { return [...flights] },
    findByUrl: (url) => flights.find((f) => keyOf(f.url) === keyOf(url ?? '')),
    onChange: (fn) => listeners.add(fn)
  }
}
