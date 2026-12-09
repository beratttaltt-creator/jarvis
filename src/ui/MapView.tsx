import { memo, useEffect, useRef, useState } from 'react'
import type { MapPlace, MapTarget } from '../store'
import { LITE_GRAPHICS, t as tr } from '../config'

/**
 * The map blade: start on the whole world, fly to the place, mark it.
 *
 * One 2D canvas and a couple of DOM overlays, on purpose. This has to run on
 * an Intel HD 6000 next to a bloomed three.js scene, so there is no WebGL map
 * library and no globe — just raster tiles drawn with drawImage, at most thirty
 * frames a second, and nothing at all once the flight has landed (the pulsing
 * marker is a CSS animation on a small element, which costs the compositor
 * next to nothing).
 *
 * Tiles are OpenStreetMap's own standard tiles: no key, CORS headers, and a
 * usage policy this fits — a few dozen tiles per question, at most two
 * connections, cached here and by the browser, attribution on the map. (CARTO's
 * dark basemap was the first choice and now answers any browser with a Referer
 * with an "API KEY REQUIRED" tile.) They are fetched rather than loaded through
 * <img>, because the page CSP only allows images from the bridge and connect-src
 * already allows https; that also makes the pixels readable, so each tile is
 * recoloured once, on arrival, into the interface's dark palette — Safari 17
 * has no canvas `filter`, and a CSS filter on the canvas would recolour the
 * route and graticule too and cost a filter pass on every frame.
 *
 * The camera path is van Wijk & Nuij's "smooth and efficient zooming and
 * panning" (the one d3.interpolateZoom implements): it rises a little to pan
 * and descends on the target, which reads as flying rather than sliding.
 */

const TILE = 256
const MAX_Z = 18
const FPS = 30
const DPR =
  !LITE_GRAPHICS && typeof window !== 'undefined' && window.devicePixelRatio > 1.5 ? 2 : 1

const tileUrl = (z: number, x: number, y: number) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`

/**
 * Light OSM cartography into the HUD's dark cyan: invert the luminance and
 * tint it. Land goes near-black, water a shade lighter, labels bright cyan.
 * Once per tile (65k pixels, about a millisecond), never per frame.
 */
let scratch: HTMLCanvasElement | null = null
async function recolour(raw: ImageBitmap): Promise<ImageBitmap> {
  scratch ??= document.createElement('canvas')
  scratch.width = raw.width
  scratch.height = raw.height
  const c = scratch.getContext('2d', { willReadFrequently: true })
  if (!c) return raw
  c.drawImage(raw, 0, 0)
  const img = c.getImageData(0, 0, raw.width, raw.height)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const v = 255 - (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11)
    d[i] = 3 + v * 0.3
    d[i + 1] = 9 + v * 0.66
    d[i + 2] = 15 + v * 0.8
  }
  c.putImageData(img, 0, 0)
  raw.close()
  return createImageBitmap(scratch)
}

/* -------------------------------------------------------------- projection */

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Web mercator, normalised so the world is the unit square. */
const mx = (lon: number) => (lon + 180) / 360
const my = (lat: number) => {
  const s = Math.sin((clamp(lat, -85.05, 85.05) * Math.PI) / 180)
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)
}

type View = { cx: number; cy: number; z: number }

/* -------------------------------------------------------------- tile cache */

type Entry = { state: 'queued' | 'loading' | 'ok' | 'fail'; bmp?: ImageBitmap }

/** Shared by every map blade, so a second question about a nearby place is instant. */
const cache = new Map<string, Entry>()
type Job = { key: string; z: number; x: number; y: number }
/** What the flight starts and lands on, fetched in order before anything else. */
const urgent: Job[] = []
/** What is on screen mid-flight, newest first. */
const queue: Job[] = []
const listeners = new Set<() => void>()
let inflight = 0
let loaded = 0
let failed = 0
// The OSM tile policy asks for few parallel connections.
const MAX_INFLIGHT = 2
const MAX_QUEUE = 48
const MAX_CACHED = 160

function evict() {
  if (cache.size <= MAX_CACHED) return
  for (const [key, e] of cache) {
    if (cache.size <= MAX_CACHED) break
    if (e.state === 'loading') continue
    e.bmp?.close()
    cache.delete(key)
  }
}

function pump() {
  while (inflight < MAX_INFLIGHT && (urgent.length || queue.length)) {
    const job = (urgent.length ? urgent : queue).shift()!
    const entry = cache.get(job.key)
    if (!entry || entry.state !== 'queued') continue
    entry.state = 'loading'
    inflight++
    fetch(tileUrl(job.z, job.x, job.y), { mode: 'cors', credentials: 'omit' })
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status))
        return r.blob()
      })
      .then((b) => createImageBitmap(b))
      .then(recolour)
      .then((bmp) => {
        entry.state = 'ok'
        entry.bmp = bmp
        loaded++
      })
      .catch(() => {
        entry.state = 'fail'
        failed++
      })
      .finally(() => {
        inflight--
        evict()
        listeners.forEach((fn) => fn())
        pump()
      })
  }
}

/** Ask for a tile; newest requests first, since they are what is on screen now. */
function want(z: number, x: number, y: number, first = false) {
  const key = `${z}/${x}/${y}`
  const e = cache.get(key)
  if (e) {
    if (e.state === 'ok') {
      // Re-insert: Map order is the eviction order, so this marks it recent.
      cache.delete(key)
      cache.set(key, e)
    }
    return
  }
  cache.set(key, { state: 'queued' })
  if (first) {
    urgent.push({ key, z, x, y })
    pump()
    return
  }
  queue.unshift({ key, z, x, y })
  // Requests for a zoom level the flight has already passed are worthless;
  // drop the oldest and forget them so they can be asked for again.
  while (queue.length > MAX_QUEUE) {
    const old = queue.pop()!
    if (cache.get(old.key)?.state === 'queued') cache.delete(old.key)
  }
  pump()
}

function tileAt(z: number, x: number, y: number): ImageBitmap | undefined {
  const e = cache.get(`${z}/${x}/${y}`)
  return e?.state === 'ok' ? e.bmp : undefined
}

/* -------------------------------------------------------------- flight path */

/** van Wijk smooth zoom between [cx, cy, w] states; w is the view width in world units. */
function smoothZoom(p0: [number, number, number], p1: [number, number, number]) {
  const rho = Math.SQRT2
  const rho2 = 2
  const rho4 = 4
  const [ux0, uy0, w0] = p0
  const [ux1, uy1, w1] = p1
  const dx = ux1 - ux0
  const dy = uy1 - uy0
  const d2 = dx * dx + dy * dy
  if (d2 < 1e-12) {
    const S = Math.log(w1 / w0) / rho
    return {
      S,
      at: (t: number): [number, number, number] => [ux0 + t * dx, uy0 + t * dy, w0 * Math.exp(rho * t * S)],
    }
  }
  const d1 = Math.sqrt(d2)
  const b0 = (w1 * w1 - w0 * w0 + rho4 * d2) / (2 * w0 * rho2 * d1)
  const b1 = (w1 * w1 - w0 * w0 - rho4 * d2) / (2 * w1 * rho2 * d1)
  const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0)
  const r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1)
  const S = (r1 - r0) / rho
  return {
    S,
    at: (t: number): [number, number, number] => {
      const s = t * S
      const u = (w0 / (rho2 * d1)) * (Math.cosh(r0) * Math.tanh(rho * s + r0) - Math.sinh(r0))
      return [ux0 + u * dx, uy0 + u * dy, (w0 * Math.cosh(r0)) / Math.cosh(rho * s + r0)]
    },
  }
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)

/** Points along the great circle from a to b, in mercator, unwrapped so x is continuous. */
function greatCircle(a: MapPlace, b: MapPlace, n = 64): [number, number][] {
  const rad = Math.PI / 180
  const toV = (p: MapPlace) => [
    Math.cos(p.lat * rad) * Math.cos(p.lon * rad),
    Math.cos(p.lat * rad) * Math.sin(p.lon * rad),
    Math.sin(p.lat * rad),
  ]
  const va = toV(a)
  const vb = toV(b)
  const dot = clamp(va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2], -1, 1)
  const omega = Math.acos(dot)
  const out: [number, number][] = []
  let prevX: number | null = null
  for (let i = 0; i <= n; i++) {
    const f = i / n
    let v = va
    if (omega > 1e-6) {
      const k0 = Math.sin((1 - f) * omega) / Math.sin(omega)
      const k1 = Math.sin(f * omega) / Math.sin(omega)
      v = [k0 * va[0] + k1 * vb[0], k0 * va[1] + k1 * vb[1], k0 * va[2] + k1 * vb[2]]
    }
    const lat = Math.atan2(v[2], Math.hypot(v[0], v[1])) / rad
    const lon = Math.atan2(v[1], v[0]) / rad
    let x = mx(lon)
    if (prevX !== null) x += Math.round(prevX - x)
    prevX = x
    out.push([x, my(lat)])
  }
  return out
}

/* -------------------------------------------------------------- drawing */

function gratStep(pxPerDeg: number) {
  for (const s of [0.1, 0.5, 1, 5, 10, 30]) if (s * pxPerDeg >= 70) return s
  return 30
}

function draw(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  view: View,
  accent: string,
  fetchZ: number | null,
  route: [number, number][] | null,
  routeProgress: number,
) {
  const S = TILE * 2 ** view.z // CSS px per world unit
  const left = view.cx - W / 2 / S
  const top = view.cy - H / 2 / S
  const sx = (x: number) => (x - left) * S
  const sy = (y: number) => (y - top) * S

  ctx.setTransform(DPR, 0, 0, DPR, 0, 0)
  ctx.fillStyle = '#03080d'
  ctx.fillRect(0, 0, W, H)

  // Graticule underneath: what you see while tiles load, and all you see offline.
  ctx.strokeStyle = accent
  ctx.globalAlpha = 0.13
  ctx.lineWidth = 1
  const step = gratStep(S / 360)
  ctx.beginPath()
  const lonL = left * 360 - 180
  const lonR = (left + W / S) * 360 - 180
  for (let lon = Math.ceil(lonL / step) * step; lon <= lonR; lon += step) {
    const x = Math.round(sx(mx(lon))) + 0.5
    ctx.moveTo(x, 0)
    ctx.lineTo(x, H)
  }
  for (let lat = -80; lat <= 80; lat += step) {
    const y = Math.round(sy(my(lat))) + 0.5
    if (y < 0 || y > H) continue
    ctx.moveTo(0, y)
    ctx.lineTo(W, y)
  }
  ctx.stroke()
  ctx.globalAlpha = 1

  // Tiles at the level nearest the current zoom, falling back to ancestors.
  const tz = clamp(Math.round(view.z), 0, MAX_Z)
  const n = 2 ** tz
  const x0 = Math.floor(left * n)
  const x1 = Math.floor((left + W / S) * n)
  const y0 = Math.max(0, Math.floor(top * n))
  const y1 = Math.min(n - 1, Math.floor((top + H / S) * n))
  for (let ty = y0; ty <= y1; ty++) {
    for (let txu = x0; txu <= x1; txu++) {
      const tx = ((txu % n) + n) % n
      if (fetchZ !== null) {
        const k = 2 ** (tz - fetchZ)
        if (k >= 1) want(fetchZ, Math.floor(tx / k), Math.floor(ty / k))
        else want(tz, tx, ty)
      }
      const dx = Math.floor(sx(txu / n))
      const dy = Math.floor(sy(ty / n))
      const dw = Math.ceil(sx((txu + 1) / n)) - dx
      const dh = Math.ceil(sy((ty + 1) / n)) - dy
      for (let up = 0; up <= 8 && tz - up >= 0; up++) {
        const k = 2 ** up
        const bmp = tileAt(tz - up, Math.floor(tx / k), Math.floor(ty / k))
        if (!bmp) continue
        const src = bmp.width / k
        ctx.drawImage(bmp, (tx % k) * src, (ty % k) * src, src, src, dx, dy, dw, dh)
        break
      }
    }
  }

  // The route, drawn as far as the flight has got.
  if (route && routeProgress > 0) {
    const upto = Math.max(1, Math.floor((route.length - 1) * routeProgress))
    // Draw every copy of the world the view spans, so a route is never cut at the seam.
    for (let wrap = Math.floor(left) - 1; wrap <= Math.floor(left + W / S) + 1; wrap++) {
      ctx.beginPath()
      for (let i = 0; i <= upto; i++) {
        const [x, y] = route[i]
        const X = sx(x + wrap)
        const Y = sy(y)
        if (i === 0) ctx.moveTo(X, Y)
        else ctx.lineTo(X, Y)
      }
      ctx.strokeStyle = accent
      ctx.globalAlpha = 0.25
      ctx.lineWidth = 6
      ctx.stroke()
      ctx.globalAlpha = 1
      ctx.lineWidth = 1.6
      ctx.setLineDash([7, 5])
      ctx.stroke()
      ctx.setLineDash([])
      const [fx, fy] = route[0]
      ctx.beginPath()
      ctx.arc(sx(fx + wrap), sy(fy), 4, 0, Math.PI * 2)
      ctx.fillStyle = accent
      ctx.fill()
    }
  }
}

/* -------------------------------------------------------------- component */

const fmtCoord = (lat: number, lon: number) =>
  `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? tr('N', 'K') : tr('S', 'G')} · ` +
  `${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? tr('E', 'D') : tr('W', 'B')}`

export const MapView = memo(function MapView({ target }: { target: MapTarget }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const pin = useRef<HTMLDivElement>(null)
  const [landed, setLanded] = useState(false)
  const [offline, setOffline] = useState(false)

  useEffect(() => {
    const el = box.current
    const cv = canvas.current
    const ctx = cv?.getContext('2d', { alpha: false })
    if (!el || !cv || !ctx) return
    ctx.imageSmoothingEnabled = true

    const accent =
      getComputedStyle(el).getPropertyValue('--accent').trim() || '#00e5ff'

    const tx = mx(target.lon)
    const ty = my(target.lat)
    let route: [number, number][] | null = null
    if (target.from && Number.isFinite(target.from.lat) && Number.isFinite(target.from.lon)) {
      route = greatCircle(target.from, target)
      // Unwrapped so the route ends on the target's own copy of the world.
      const shift = tx - route[route.length - 1][0]
      route = route.map(([x, y]) => [x + shift, y] as [number, number])
    }

    let W = 0
    let H = 0
    const size = () => {
      W = Math.max(1, el.clientWidth)
      H = Math.max(1, el.clientHeight)
      cv.width = Math.round(W * DPR)
      cv.height = Math.round(H * DPR)
      cv.style.width = `${W}px`
      cv.style.height = `${H}px`
    }
    size()

    // Start: the whole world, a little north of the equator where the land is.
    const zWorld = Math.log2(W / TILE)
    const start: View = { cx: 0.5, cy: my(18), z: zWorld }

    // End: the place at its own scale, or both ends of a route framed together.
    let end: View
    if (route) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
      for (const [x, y] of route) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x)
        minY = Math.min(minY, y); maxY = Math.max(maxY, y)
      }
      const span = Math.max((maxX - minX) * 1.35, ((maxY - minY) * 1.5 * W) / H, 1e-6)
      end = {
        cx: (minX + maxX) / 2,
        cy: (minY + maxY) / 2,
        z: clamp(Math.log2(W / (TILE * span)), zWorld, target.zoom ?? 12),
      }
    } else {
      end = { cx: tx, cy: ty, z: clamp(target.zoom ?? 11, 1, MAX_Z) }
    }

    const toW = (v: View): [number, number, number] => [v.cx, v.cy, W / (TILE * 2 ** v.z)]
    const W0 = W
    const path = smoothZoom(toW(start), toW(end))
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const HOLD = reduced ? 0 : 700
    const FLY = reduced ? 0 : clamp(path.S * 1000, 2200, 4200)

    let view: View = reduced ? end : start
    let phase: 'hold' | 'fly' | 'landed' = reduced ? 'landed' : 'hold'
    let routeP = reduced ? 1 : 0
    let raf = 0
    let last = 0
    let dirty = true
    let born = performance.now()

    // The final view's tiles first, so they are ready when the flight arrives.
    const prefetch = (v: View) => {
      const keys: string[] = []
      const z = clamp(Math.round(v.z), 0, MAX_Z)
      const n = 2 ** z
      const S = TILE * 2 ** v.z
      for (let y = Math.floor((v.cy - H / 2 / S) * n); y <= Math.floor((v.cy + H / 2 / S) * n); y++) {
        for (let x = Math.floor((v.cx - W / 2 / S) * n); x <= Math.floor((v.cx + W / 2 / S) * n); x++) {
          if (y < 0 || y >= n) continue
          want(z, ((x % n) + n) % n, y, true)
          keys.push(`${z}/${((x % n) + n) % n}/${y}`)
        }
      }
      return keys
    }
    const startKeys = prefetch(start)
    prefetch(end)
    // The world view is held until its tiles are in (or a moment has passed),
    // so the flight starts from a map rather than from an empty grid.
    const startReady = () =>
      startKeys.every((k) => {
        const st = cache.get(k)?.state
        return st === 'ok' || st === 'fail'
      })

    const placePin = () => {
      const p = pin.current
      if (!p) return
      const S = TILE * 2 ** view.z
      const x = (tx - view.cx) * S + W / 2
      const y = (ty - view.cy) * S + H / 2
      p.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`
    }

    const frame = (now: number) => {
      raf = 0
      if (now - last < 1000 / FPS - 2) {
        raf = requestAnimationFrame(frame)
        return
      }
      last = now
      let t = now - born
      if (phase === 'hold' && t >= HOLD && (startReady() || t >= HOLD + 1200)) {
        phase = 'fly'
        born = now - HOLD
        t = HOLD
      }
      if (phase === 'fly') {
        const f = clamp((t - HOLD) / FLY, 0, 1)
        const [cx, cy, w] = path.at(easeInOut(f))
        view = { cx, cy, z: Math.log2(W0 / (TILE * w)) }
        routeP = route ? clamp((f - 0.25) / 0.75, 0, 1) : 0
        if (f >= 1) {
          view = end
          routeP = 1
          phase = 'landed'
          setLanded(true)
        }
        dirty = true
      }
      if (dirty) {
        // In flight, only fetch every other zoom level: the in-between ones are
        // on screen for a fraction of a second and ancestors stand in fine.
        const fetchZ =
          phase === 'landed'
            ? clamp(Math.round(view.z), 0, MAX_Z)
            : clamp(Math.floor(view.z / 2) * 2, 0, MAX_Z)
        draw(ctx, W, H, view, accent, fetchZ, route, routeP)
        placePin()
        dirty = false
      }
      // Landed and drawn: stop. A tile arriving or a resize wakes it again.
      if (phase !== 'landed') raf = requestAnimationFrame(frame)
    }

    const wake = () => {
      dirty = true
      if (loaded === 0 && failed > 6) setOffline(true)
      if (!raf) raf = requestAnimationFrame(frame)
    }
    listeners.add(wake)
    const ro = new ResizeObserver(() => {
      size()
      wake()
    })
    ro.observe(el)
    if (reduced) setLanded(true)
    raf = requestAnimationFrame(frame)

    return () => {
      listeners.delete(wake)
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [target])

  const from = target.from
  return (
    <div ref={box} className={`mp${landed ? ' mp-landed' : ''}`}>
      <canvas ref={canvas} className="mp-canvas" />
      <div className="mp-vignette" />
      <div ref={pin} className="mp-pin">
        <span className="mp-ring" />
        <span className="mp-ring mp-ring-2" />
        <span className="mp-dot" />
      </div>
      <div className="mp-card">
        <div className="mp-name">{target.name}</div>
        {target.label && <div className="mp-label">{target.label}</div>}
        <div className="mp-coord">{fmtCoord(target.lat, target.lon)}</div>
        {from && target.distanceKm !== undefined && (
          <div className="mp-dist">
            {from.name} → {target.name} ·{' '}
            <span className="mp-km">{target.distanceKm.toLocaleString('tr-TR')} km</span>{' '}
            <span className="mp-dim">{tr('great circle', 'kuş uçuşu')}</span>
          </div>
        )}
      </div>
      {offline && <div className="mp-offline">{tr('Map tiles unavailable', 'Harita karoları yüklenemedi')}</div>}
      <div className="mp-attr">© OpenStreetMap</div>
    </div>
  )
})
