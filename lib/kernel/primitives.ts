import { isKernelShape, shapeKind, shapeValue, type KernelContext, type KernelShape } from './types'
import { KernelAxis, KernelLocation, KernelPlane, applyLocation, kernelShapeList } from './values'

type Vec2 = [number, number]
type Vec3 = [number, number, number]
type Mat2D = [number, number, number, number, number, number] // [a, b, c, d, e, f]

const EPS = 1e-9
const CODE_TOLERANCE = 1e-4
const SVG_ARC_TOLERANCE = 1e-6
const TOL_DIGITS = 6
const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import',
  'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
])
const decoder = new TextDecoder()

export interface SvgSourceStore {
  readonly root: string
  read(input: unknown): Uint8Array
  exists(name: string): boolean
}

function formatG(value: number, precision: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (Math.abs(value) === 0) return '0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  const [mantissaRaw, expRaw] = abs.toExponential(precision - 1).split('e')
  const exp = Number(expRaw)
  if (exp < -4 || exp >= precision) {
    const mantissa = mantissaRaw!.includes('.') ? mantissaRaw!.replace(/\.?0+$/, '') : mantissaRaw!
    const expSign = exp >= 0 ? '+' : '-'
    return `${sign}${mantissa}e${expSign}${String(Math.abs(exp)).padStart(2, '0')}`
  }
  const decimals = Math.max(0, precision - 1 - exp)
  const fixed = abs.toFixed(decimals)
  const trimmed = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed
  return `${sign}${trimmed}`
}

function formatVecG(vec: Vec3, precision = 6): string {
  const trim = (x: number) => (Math.abs(x) > SVG_ARC_TOLERANCE ? Number(x.toFixed(precision)) : 0)
  return `(${formatG(trim(vec[0]), precision)}, ${formatG(trim(vec[1]), precision)}, ${formatG(trim(vec[2]), precision)})`
}

function formatLocG(loc: KernelLocation, precision = 6): string {
  return `(${formatVecG(loc.position.toTuple(), precision)}, ${formatVecG(loc.orientation.toTuple(), precision)})`
}

function fmtPoint2(pt: Vec2, precision: number): string {
  return `(${formatG(pt[0], precision)}, ${formatG(pt[1], precision)})`
}

function applyMat2D(m: Mat2D, p: Vec2): Vec2 {
  return [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]]
}

function multiplyMat2D(a: Mat2D, b: Mat2D): Mat2D {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ]
}

function parseSvgTransform2D(source: string): Mat2D {
  let current: Mat2D = [1, 0, 0, 1, 0, 0]
  for (const match of source.matchAll(/([\w]+)\s*\(([^)]*)\)/g)) {
    const kind = match[1]!
    const vals = match[2]!.trim().split(/[\s,]+/).filter(Boolean).map(Number)
    if (vals.some(v => !Number.isFinite(v))) throw new Error('Invalid SVG transform')
    let next: Mat2D
    if (kind === 'translate') {
      next = [1, 0, 0, 1, vals[0] ?? 0, vals[1] ?? 0]
    } else if (kind === 'scale') {
      const sx = vals[0] ?? 1, sy = vals[1] ?? sx
      next = [sx, 0, 0, sy, 0, 0]
    } else if (kind === 'rotate') {
      const angle = (vals[0] ?? 0) * Math.PI / 180, cx = vals[1] ?? 0, cy = vals[2] ?? 0
      const c = Math.cos(angle), s = Math.sin(angle)
      next = [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy]
    } else if (kind === 'matrix') {
      if (vals.length !== 6) throw new Error('SVG matrix requires six coordinates')
      const [m00, m10, m01, m11, tx, ty] = vals as [number, number, number, number, number, number]
      if (Math.abs(m00 * m01 + m10 * m11) > 1e-8) throw new Error('Sheared SVG matrix transforms are not supported')
      next = [m00, m10, m01, m11, tx, ty]
    } else {
      throw new Error(`Unsupported SVG transform ${kind}`)
    }
    current = multiplyMat2D(current, next)
  }
  return current
}

type SvgSegment =
  | { kind: 'Line'; start: Vec2; end: Vec2 }
  | { kind: 'QuadraticBezier'; start: Vec2; control: Vec2; end: Vec2 }
  | { kind: 'CubicBezier'; start: Vec2; control1: Vec2; control2: Vec2; end: Vec2 }
  | { kind: 'Arc'; start: Vec2; end: Vec2; rx: number; ry: number; rotation: number; largeArc: boolean; sweep: boolean }

function parseSvgAttributes(source: string): Record<string, string> {
  return Object.fromEntries(
    [...source.matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/gs)].map(match => [
      match[1]!,
      match[3]!.replace(/&(?:amp|lt|gt|quot|apos);/g, v => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[v]!),
    ]),
  )
}

function dist2(a: Vec2, b: Vec2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1])
}

function parseSvgPathSegments(d: string): SvgSegment[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g) ?? []
  const segments: SvgSegment[] = []
  let index = 0
  let command = ''
  let point: Vec2 = [0, 0]
  let start: Vec2 = [0, 0]
  let hasSubpath = false
  let control: Vec2 | undefined
  let previous = ''

  const read = (): number => {
    if (index >= tokens.length || /^[a-zA-Z]$/.test(tokens[index]!)) throw new Error('Malformed SVG path')
    const n = Number(tokens[index++])
    if (!Number.isFinite(n)) throw new Error('Invalid SVG coordinate')
    return n
  }

  while (index < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[index]!)) command = tokens[index++]!
    if (!command) throw new Error('SVG path must start with a command')
    const upper = command.toUpperCase()
    const relative = upper !== command
    const nextPoint = (): Vec2 => {
      const x = read(), y = read()
      return [x + (relative ? point[0] : 0), y + (relative ? point[1] : 0)]
    }
    const reflect = (): Vec2 => (control ? [point[0] * 2 - control[0], point[1] * 2 - control[1]] : [point[0], point[1]])

    if (upper === 'M') {
      point = nextPoint()
      start = [point[0], point[1]]
      hasSubpath = true
      command = relative ? 'l' : 'L'
      control = undefined
    } else if (upper === 'Z') {
      if (!hasSubpath) throw new Error('SVG path segment has no starting point')
      if (dist2(point, start) > EPS) segments.push({ kind: 'Line', start: [point[0], point[1]], end: [start[0], start[1]] })
      point = [start[0], start[1]]
      command = ''
      control = undefined
    } else {
      if (!hasSubpath) throw new Error('SVG path segment has no starting point')
      if (upper === 'L') {
        const end = nextPoint()
        if (dist2(point, end) > EPS) segments.push({ kind: 'Line', start: [point[0], point[1]], end })
        point = end
        control = undefined
      } else if (upper === 'H') {
        const end: Vec2 = [read() + (relative ? point[0] : 0), point[1]]
        if (dist2(point, end) > EPS) segments.push({ kind: 'Line', start: [point[0], point[1]], end })
        point = end
        control = undefined
      } else if (upper === 'V') {
        const end: Vec2 = [point[0], read() + (relative ? point[1] : 0)]
        if (dist2(point, end) > EPS) segments.push({ kind: 'Line', start: [point[0], point[1]], end })
        point = end
        control = undefined
      } else if (upper === 'C') {
        const c1 = nextPoint(), c2 = nextPoint(), end = nextPoint()
        segments.push({ kind: 'CubicBezier', start: [point[0], point[1]], control1: c1, control2: c2, end })
        point = end
        control = c2
      } else if (upper === 'S') {
        const c1 = ['C', 'S'].includes(previous) ? reflect() : ([point[0], point[1]] as Vec2)
        const c2 = nextPoint(), end = nextPoint()
        segments.push({ kind: 'CubicBezier', start: [point[0], point[1]], control1: c1, control2: c2, end })
        point = end
        control = c2
      } else if (upper === 'Q') {
        const c1 = nextPoint(), end = nextPoint()
        segments.push({ kind: 'QuadraticBezier', start: [point[0], point[1]], control: c1, end })
        point = end
        control = c1
      } else if (upper === 'T') {
        const c1 = ['Q', 'T'].includes(previous) ? reflect() : ([point[0], point[1]] as Vec2)
        const end = nextPoint()
        segments.push({ kind: 'QuadraticBezier', start: [point[0], point[1]], control: c1, end })
        point = end
        control = c1
      } else if (upper === 'A') {
        const rx = read(), ry = read(), rotation = read(), large = read(), sweep = read(), end = nextPoint()
        if (![0, 1].includes(large) || ![0, 1].includes(sweep)) throw new Error('Invalid SVG arc flags')
        if (dist2(point, end) > EPS) {
          if (!rx || !ry) segments.push({ kind: 'Line', start: [point[0], point[1]], end })
          else segments.push({ kind: 'Arc', start: [point[0], point[1]], end, rx: Math.abs(rx), ry: Math.abs(ry), rotation, largeArc: !!large, sweep: !!sweep })
        }
        point = end
        control = undefined
      } else {
        throw new Error(`Unsupported SVG path command ${command}`)
      }
    }
    previous = upper
  }
  return segments
}

function transformSvgSegment(seg: SvgSegment, m: Mat2D): SvgSegment {
  const isIdentity = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0
  if (isIdentity) return seg
  if (seg.kind === 'Line') return { kind: 'Line', start: applyMat2D(m, seg.start), end: applyMat2D(m, seg.end) }
  if (seg.kind === 'QuadraticBezier') return { kind: 'QuadraticBezier', start: applyMat2D(m, seg.start), control: applyMat2D(m, seg.control), end: applyMat2D(m, seg.end) }
  if (seg.kind === 'CubicBezier') return { kind: 'CubicBezier', start: applyMat2D(m, seg.start), control1: applyMat2D(m, seg.control1), control2: applyMat2D(m, seg.control2), end: applyMat2D(m, seg.end) }
  // Orthogonal transform (no shear): decompose linear part combined with ellipse axes
  const phi = seg.rotation * Math.PI / 180
  const ux: Vec2 = [m[0] * Math.cos(phi) + m[2] * Math.sin(phi), m[1] * Math.cos(phi) + m[3] * Math.sin(phi)]
  const uy: Vec2 = [-m[0] * Math.sin(phi) + m[2] * Math.cos(phi), -m[1] * Math.sin(phi) + m[3] * Math.cos(phi)]
  const rx = seg.rx * Math.hypot(ux[0], ux[1])
  const ry = seg.ry * Math.hypot(uy[0], uy[1])
  const det = m[0] * m[3] - m[1] * m[2]
  const rotation = Math.atan2(ux[1], ux[0]) * 180 / Math.PI
  return {
    kind: 'Arc',
    start: applyMat2D(m, seg.start),
    end: applyMat2D(m, seg.end),
    rx,
    ry,
    rotation,
    largeArc: seg.largeArc,
    sweep: det < 0 ? !seg.sweep : seg.sweep,
  }
}

function svgArcCenterParams(arc: Extract<SvgSegment, { kind: 'Arc' }>) {
  let rx = Math.abs(arc.rx), ry = Math.abs(arc.ry)
  const phi = (arc.rotation % 360) * Math.PI / 180
  const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi)
  const dx2 = (arc.start[0] - arc.end[0]) / 2, dy2 = (arc.start[1] - arc.end[1]) / 2
  const x1p = cosPhi * dx2 + sinPhi * dy2
  const y1p = -sinPhi * dx2 + cosPhi * dy2

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
  if (lambda > 1) {
    const s = Math.sqrt(lambda)
    rx *= s
    ry *= s
  }

  const rx2 = rx * rx, ry2 = ry * ry, x1p2 = x1p * x1p, y1p2 = y1p * y1p
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2)
  const den = rx2 * y1p2 + ry2 * x1p2
  const factor = (arc.largeArc === arc.sweep ? -1 : 1) * (den > EPS ? Math.sqrt(num / den) : 0)
  const cxp = factor * (rx * y1p) / ry
  const cyp = factor * (-ry * x1p) / rx
  const cx = cosPhi * cxp - sinPhi * cyp + (arc.start[0] + arc.end[0]) / 2
  const cy = sinPhi * cxp + cosPhi * cyp + (arc.start[1] + arc.end[1]) / 2

  const angleBetween = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy)
    const cos = Math.max(-1, Math.min(1, dot / (len || 1)))
    const sign = ux * vy - uy * vx < 0 ? -1 : 1
    return sign * Math.acos(cos)
  }

  const vx1 = (x1p - cxp) / rx, vy1 = (y1p - cyp) / ry
  const vx2 = (-x1p - cxp) / rx, vy2 = (-y1p - cyp) / ry
  const theta1 = angleBetween(1, 0, vx1, vy1)
  let delta = angleBetween(vx1, vy1, vx2, vy2)
  if (!arc.sweep && delta > 0) delta -= 2 * Math.PI
  else if (arc.sweep && delta < 0) delta += 2 * Math.PI

  const midAngle = theta1 + delta / 2
  const mxLocalX = rx * Math.cos(midAngle), mxLocalY = ry * Math.sin(midAngle)
  const midPoint: Vec2 = [
    cx + cosPhi * mxLocalX - sinPhi * mxLocalY,
    cy + sinPhi * mxLocalX + cosPhi * mxLocalY,
  ]

  return {
    center: [cx, cy] as Vec2,
    rx,
    ry,
    startAngle: theta1 * 180 / Math.PI,
    arcSize: delta * 180 / Math.PI,
    rotation: arc.rotation,
    midPoint,
  }
}

function arcSegmentToCode(arc: Extract<SvgSegment, { kind: 'Arc' }>, precision: number): string {
  const params = svgArcCenterParams(arc)
  if (Math.abs(params.rx - params.ry) <= SVG_ARC_TOLERANCE) {
    const shortSagitta = !arc.largeArc
    const chordDx = arc.end[0] - arc.start[0], chordDy = arc.end[1] - arc.start[1]
    const chordLen = Math.hypot(chordDx, chordDy)
    const leftX = -chordDy / (chordLen || 1), leftY = chordDx / (chordLen || 1)
    const midChordX = (arc.start[0] + arc.end[0]) / 2, midChordY = (arc.start[1] + arc.end[1]) / 2
    const desiredSagitta = (params.midPoint[0] - midChordX) * leftX + (params.midPoint[1] - midChordY) * leftY
    const radiusSign = desiredSagitta * (shortSagitta ? 1 : -1) >= -EPS ? 1 : -1
    const signedRadius = radiusSign * params.rx
    return `RadiusArc(${fmtPoint2(arc.start, precision)}, ${fmtPoint2(arc.end, precision)}, ${formatG(signedRadius, precision)}, ${shortSagitta ? 'True' : 'False'})`
  }
  return (
    `EllipticalCenterArc(${fmtPoint2(params.center, precision)}, `
    + `${formatG(params.rx, precision)}, ${formatG(params.ry, precision)}, `
    + `start_angle=${formatG(params.startAngle, precision)}, `
    + `arc_size=${formatG(params.arcSize, precision)}, `
    + `rotation=${formatG(params.rotation, precision)})`
  )
}

function deriveBuilderName(rawName: string | undefined, storeRoot: string): string {
  if (!rawName) return 'builder'
  let base = rawName.replace(/\\/g, '/').split('/').at(-1) ?? ''
  const rootId = storeRoot.replace(/^\//, '')
  const filePrefix = new RegExp(`^file-${rootId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+-`)
  base = base.replace(/^inline-\d+-/, '').replace(filePrefix, '')
  const stem = base.split('.')[0] ?? ''
  if (!stem || PYTHON_KEYWORDS.has(stem)) return 'builder'
  return /^[_\p{ID_Start}][\p{ID_Continue}]*$/u.test(stem) ? stem : 'builder'
}

export function importSvgAsBuildlineCode(
  args: any[],
  kwargs: Record<string, any>,
  store: SvgSourceStore,
): [string, string] {
  for (const key of Object.keys(kwargs)) {
    if (key !== 'file_name' && key !== 'precision') throw new TypeError(`Unknown import_svg_as_buildline_code keyword ${key}`)
  }
  if (args.length > 2) throw new TypeError('import_svg_as_buildline_code accepts at most two arguments')
  if (args.length >= 1 && Object.hasOwn(kwargs, 'file_name')) throw new TypeError('Duplicate argument file_name')
  if (args.length >= 2 && Object.hasOwn(kwargs, 'precision')) throw new TypeError('Duplicate argument precision')

  const input = args.length >= 1 ? args[0] : kwargs.file_name
  if (input === undefined || input === null) throw new TypeError('import_svg_as_buildline_code requires file_name')
  const precision = args.length >= 2 ? args[1] : (kwargs.precision ?? TOL_DIGITS)
  if (typeof precision !== 'number' || !Number.isInteger(precision) || precision < 1) {
    throw new RangeError('precision must be a positive integer')
  }

  let source: string
  let rawPath: string | undefined
  if (typeof input === 'string') {
    rawPath = input
    source = decoder.decode(store.read(input))
  } else if (input instanceof Uint8Array) {
    const decoded = decoder.decode(input)
    if (!/<svg\b/i.test(decoded) && decoded.trim().length > 0 && !decoded.includes('\0') && store.exists(decoded)) {
      rawPath = decoded
      source = decoder.decode(store.read(decoded))
    } else {
      source = decoded
    }
  } else {
    source = decoder.decode(store.read(input))
  }

  if (!/<svg\b/i.test(source) || /<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('Invalid SVG document')

  const builderName = deriveBuilderName(rawPath, store.root)
  const stack: { tag: string; attributes: Record<string, string> }[] = []
  const allSegments: SvgSegment[] = []

  for (const match of source.matchAll(/<\s*(\/?)\s*([\w:-]+)\b([^>]*?)(\/?)>/gs)) {
    const [, closing, tag, attributeSource, selfClosing] = match
    if (closing) {
      if (stack.at(-1)?.tag === tag) stack.pop()
      continue
    }
    const attributes = parseSvgAttributes(attributeSource!)
    const styles = Object.assign({}, ...stack.map(item => item.attributes), attributes)
    if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(styles.style ?? '') || styles.display === 'none' || styles.visibility === 'hidden') {
      if (!selfClosing) stack.push({ tag: tag!, attributes })
      continue
    }
    const n = (key: string, fallback = 0) => {
      const value = parseFloat(attributes[key] ?? String(fallback))
      if (!Number.isFinite(value)) throw new Error(`Invalid SVG ${key}`)
      return value
    }

    let localSegments: SvgSegment[] = []
    if (tag === 'path') {
      localSegments = parseSvgPathSegments(attributes.d ?? '')
    } else if (tag === 'line') {
      const start: Vec2 = [n('x1'), n('y1')], end: Vec2 = [n('x2'), n('y2')]
      if (dist2(start, end) > EPS) localSegments = [{ kind: 'Line', start, end }]
    } else if (tag === 'polyline' || tag === 'polygon') {
      const numbers = (attributes.points ?? '').trim().split(/[\s,]+/).filter(Boolean).map(Number)
      if (numbers.length % 2 || numbers.some(v => !Number.isFinite(v))) throw new Error('Invalid SVG points')
      for (let i = 2; i < numbers.length; i += 2) {
        const a: Vec2 = [numbers[i - 2]!, numbers[i - 1]!], b: Vec2 = [numbers[i]!, numbers[i + 1]!]
        if (dist2(a, b) > EPS) localSegments.push({ kind: 'Line', start: a, end: b })
      }
      if (tag === 'polygon' && numbers.length >= 4) {
        const last: Vec2 = [numbers[numbers.length - 2]!, numbers[numbers.length - 1]!], first: Vec2 = [numbers[0]!, numbers[1]!]
        if (dist2(last, first) > EPS) localSegments.push({ kind: 'Line', start: last, end: first })
      }
    } else if (tag === 'rect') {
      const w = n('width'), h = n('height'), x = n('x'), y = n('y')
      let rx = attributes.rx !== undefined ? n('rx') : attributes.ry !== undefined ? n('ry') : 0
      let ry = attributes.ry !== undefined ? n('ry') : rx
      if (w > 0 && h > 0) {
        rx = Math.min(Math.max(0, rx), w / 2)
        ry = Math.min(Math.max(0, ry), h / 2)
        if (rx === 0 || ry === 0) {
          const p0: Vec2 = [x, y], p1: Vec2 = [x + w, y], p2: Vec2 = [x + w, y + h], p3: Vec2 = [x, y + h]
          localSegments = [
            { kind: 'Line', start: p0, end: p1 },
            { kind: 'Line', start: p1, end: p2 },
            { kind: 'Line', start: p2, end: p3 },
            { kind: 'Line', start: p3, end: p0 },
          ]
        } else {
          if (w > 2 * rx + EPS) localSegments.push({ kind: 'Line', start: [x + rx, y], end: [x + w - rx, y] })
          localSegments.push({ kind: 'Arc', start: [x + w - rx, y], end: [x + w, y + ry], rx, ry, rotation: 0, largeArc: false, sweep: true })
          if (h > 2 * ry + EPS) localSegments.push({ kind: 'Line', start: [x + w, y + ry], end: [x + w, y + h - ry] })
          localSegments.push({ kind: 'Arc', start: [x + w, y + h - ry], end: [x + w - rx, y + h], rx, ry, rotation: 0, largeArc: false, sweep: true })
          if (w > 2 * rx + EPS) localSegments.push({ kind: 'Line', start: [x + w - rx, y + h], end: [x + rx, y + h] })
          localSegments.push({ kind: 'Arc', start: [x + rx, y + h], end: [x, y + h - ry], rx, ry, rotation: 0, largeArc: false, sweep: true })
          if (h > 2 * ry + EPS) localSegments.push({ kind: 'Line', start: [x, y + h - ry], end: [x, y + ry] })
          localSegments.push({ kind: 'Arc', start: [x, y + ry], end: [x + rx, y], rx, ry, rotation: 0, largeArc: false, sweep: true })
        }
      }
    } else if (tag === 'circle' || tag === 'ellipse') {
      const rx = n(tag === 'circle' ? 'r' : 'rx'), ry = n(tag === 'circle' ? 'r' : 'ry'), cx = n('cx'), cy = n('cy')
      if (rx > 0 && ry > 0) {
        localSegments = [
          { kind: 'Arc', start: [cx - rx, cy], end: [cx + rx, cy], rx, ry, rotation: 0, largeArc: false, sweep: true },
          { kind: 'Arc', start: [cx + rx, cy], end: [cx - rx, cy], rx, ry, rotation: 0, largeArc: false, sweep: true },
        ]
      }
    } else if (['text', 'use', 'image', 'foreignObject'].includes(tag!)) {
      throw new Error(`SVG ${tag} geometry requires conversion to paths before importing`)
    }

    if (localSegments.length) {
      const transformSources = [...stack.map(item => item.attributes.transform), attributes.transform].filter(Boolean) as string[]
      let matrix: Mat2D = [1, 0, 0, 1, 0, 0]
      for (const sourceTransform of transformSources) matrix = multiplyMat2D(matrix, parseSvgTransform2D(sourceTransform))
      for (const seg of localSegments) allSegments.push(transformSvgSegment(seg, matrix))
    }

    if (!selfClosing && !['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'].includes(tag!)) {
      stack.push({ tag: tag!, attributes })
    }
  }

  if (!allSegments.length) throw new Error('SVG contains no supported geometry')

  const lines = [
    'from build123d import *',
    `with BuildLine() as ${builderName}:`,
  ]
  for (const seg of allSegments) {
    if (seg.kind === 'Line') {
      lines.push(`    Line(${fmtPoint2(seg.start, precision)},${fmtPoint2(seg.end, precision)})`)
    } else if (seg.kind === 'QuadraticBezier') {
      lines.push(`    Bezier(${fmtPoint2(seg.start, precision)},${fmtPoint2(seg.control, precision)},${fmtPoint2(seg.end, precision)})`)
    } else if (seg.kind === 'CubicBezier') {
      lines.push(`    Bezier(${fmtPoint2(seg.start, precision)},${fmtPoint2(seg.control1, precision)},${fmtPoint2(seg.control2, precision)},${fmtPoint2(seg.end, precision)})`)
    } else {
      lines.push(`    ${arcSegmentToCode(seg, precision)}`)
    }
  }
  return [lines.join('\n'), builderName]
}

// ---------------------------------------------------------------------------
// detect_primitives (build123d.brep_from_stl port for OpenCascade WASM)
// ---------------------------------------------------------------------------

const vAdd = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const vSub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const vScale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
const vDot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const vCross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const vLen = (a: Vec3): number => Math.hypot(a[0], a[1], a[2])

function vNorm(a: Vec3): Vec3 {
  const len = vLen(a)
  if (len <= EPS) throw new Error('Cannot normalize near-zero vector')
  return [a[0] / len, a[1] / len, a[2] / len]
}

function canonicalizeDirection(dir: Vec3): Vec3 {
  const unit = vNorm(dir)
  let maxIdx = 0
  if (Math.abs(unit[1]) > Math.abs(unit[maxIdx]!)) maxIdx = 1
  if (Math.abs(unit[2]) > Math.abs(unit[maxIdx]!)) maxIdx = 2
  return unit[maxIdx]! >= 0 ? unit : [-unit[0] || 0, -unit[1] || 0, -unit[2] || 0]
}

function meanScalar(values: number[]): number {
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

function medianScalar(values: number[]): number {
  const ordered = [...values].sort((a, b) => a - b)
  const mid = ordered.length >> 1
  return ordered.length % 2 ? ordered[mid]! : (ordered[mid - 1]! + ordered[mid]!) / 2
}

function stdScalar(values: number[]): number {
  const mean = meanScalar(values)
  let sq = 0
  for (const v of values) sq += (v - mean) ** 2
  return Math.sqrt(sq / values.length)
}

function meanVector(vectors: Vec3[]): Vec3 {
  let x = 0, y = 0, z = 0
  for (const v of vectors) { x += v[0]; y += v[1]; z += v[2] }
  return [x / vectors.length, y / vectors.length, z / vectors.length]
}

function evenlySpacedSubset<T>(values: T[], maxCount: number): T[] {
  if (maxCount <= 0) return []
  if (values.length <= maxCount) return [...values]
  if (maxCount === 1) return [values[0]!]
  const lastIndex = values.length - 1
  return Array.from({ length: maxCount }, (_, i) => values[Math.round(i * lastIndex / (maxCount - 1))]!)
}

function vertexKey(v: Vec3, digits = 6): string {
  const f = 10 ** digits
  return `${Math.round(v[0] * f)},${Math.round(v[1] * f)},${Math.round(v[2] * f)}`
}

function edgeKey(a: Vec3, b: Vec3): string {
  const ka = vertexKey(a), kb = vertexKey(b)
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`
}

function dbscan(count: number, eps: number, minSamples: number, distance: (i: number, j: number) => number): boolean[][] {
  if (count < minSamples) return []
  const neighbors: number[][] = Array.from({ length: count }, () => [])
  for (let i = 0; i < count; i++) {
    neighbors[i]!.push(i)
    for (let j = i + 1; j < count; j++) {
      if (distance(i, j) <= eps) {
        neighbors[i]!.push(j)
        neighbors[j]!.push(i)
      }
    }
  }
  const labels = new Int32Array(count).fill(-2) // -2 unvisited, -1 noise
  let clusterCount = 0
  for (let i = 0; i < count; i++) {
    if (labels[i] !== -2) continue
    if (neighbors[i]!.length < minSamples) {
      labels[i] = -1
      continue
    }
    const label = clusterCount++
    labels[i] = label
    const queue = [...neighbors[i]!]
    for (let q = 0; q < queue.length; q++) {
      const idx = queue[q]!
      if (labels[idx] === -1) labels[idx] = label
      if (labels[idx] !== -2) continue
      labels[idx] = label
      if (neighbors[idx]!.length >= minSamples) queue.push(...neighbors[idx]!)
    }
  }
  return Array.from({ length: clusterCount }, (_, c) => Array.from(labels, l => l === c))
}

function clusterPoints2D(points: Vec2[], eps: number, minSamples: number): boolean[][] {
  return dbscan(points.length, eps, minSamples, (i, j) => dist2(points[i]!, points[j]!))
}

function clusterUnitVectors(vectors: Vec3[], eps: number, minSamples: number): boolean[][] {
  return dbscan(vectors.length, eps, minSamples, (i, j) => 1 - vDot(vectors[i]!, vectors[j]!))
}

function planeBasis(normal: Vec3): [Vec3, Vec3] {
  const helper: Vec3 = Math.abs(normal[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0]
  const u = vNorm(vCross(normal, helper))
  const v = vNorm(vCross(normal, u))
  return [u, v]
}

function fitPlaneToPoints(points: Vec3[]): [Vec3, Vec3] {
  if (points.length < 3) throw new Error('Need at least three points to fit a plane')
  const centroid = meanVector(points)
  // Symmetric 3x3 covariance matrix C = X^T X
  const c = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  for (const pt of points) {
    const dx = pt[0] - centroid[0], dy = pt[1] - centroid[1], dz = pt[2] - centroid[2]
    c[0]![0]! += dx * dx; c[0]![1]! += dx * dy; c[0]![2]! += dx * dz
    c[1]![0]! += dy * dx; c[1]![1]! += dy * dy; c[1]![2]! += dy * dz
    c[2]![0]! += dz * dx; c[2]![1]! += dz * dy; c[2]![2]! += dz * dz
  }
  // Jacobi eigenvalue iteration on 3x3 symmetric matrix
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  for (let sweep = 0; sweep < 24; sweep++) {
    let p = 0, q = 1, maxOff = Math.abs(c[0]![1]!)
    if (Math.abs(c[0]![2]!) > maxOff) { p = 0; q = 2; maxOff = Math.abs(c[0]![2]!) }
    if (Math.abs(c[1]![2]!) > maxOff) { p = 1; q = 2; maxOff = Math.abs(c[1]![2]!) }
    if (maxOff <= 1e-15) break
    const app = c[p]![p]!, aqq = c[q]![q]!, apq = c[p]![q]!
    const tau = (aqq - app) / (2 * apq)
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau))
    const cs = 1 / Math.sqrt(1 + t * t), sn = t * cs
    c[p]![p] = app - t * apq
    c[q]![q] = aqq + t * apq
    c[p]![q] = 0
    c[q]![p] = 0
    const r = 3 - p - q
    const apr = c[p]![r]!, aqr = c[q]![r]!
    c[p]![r] = c[r]![p] = cs * apr - sn * aqr
    c[q]![r] = c[r]![q] = sn * apr + cs * aqr
    for (let k = 0; k < 3; k++) {
      const vkp = v[k]![p]!, vkq = v[k]![q]!
      v[k]![p] = cs * vkp - sn * vkq
      v[k]![q] = sn * vkp + cs * vkq
    }
  }
  let minIdx = 0
  if (c[1]![1]! < c[minIdx]![minIdx]!) minIdx = 1
  if (c[2]![2]! < c[minIdx]![minIdx]!) minIdx = 2
  const normal = canonicalizeDirection([v[0]![minIdx]!, v[1]![minIdx]!, v[2]![minIdx]!])
  return [centroid, normal]
}

function solveLeastSquares4(rows: [number, number, number, number][], rhs: number[]): [number, number, number, number] | null {
  const m = rows.length
  if (m < 4) return null
  const a = rows.map(r => [...r])
  const b = [...rhs]
  for (let k = 0; k < 4; k++) {
    let normSq = 0
    for (let i = k; i < m; i++) normSq += a[i]![k]! * a[i]![k]!
    const sigma = Math.sqrt(normSq)
    if (sigma <= 1e-12) return null
    const alpha = a[k]![k]! >= 0 ? -sigma : sigma
    const u0 = a[k]![k]! - alpha
    const beta = normSq - a[k]![k]! * a[k]![k]! + u0 * u0
    if (beta <= 1e-24) continue
    const u = new Float64Array(m - k)
    u[0] = u0
    for (let i = k + 1; i < m; i++) u[i - k] = a[i]![k]!
    a[k]![k] = alpha
    for (let i = k + 1; i < m; i++) a[i]![k] = 0
    for (let j = k + 1; j < 4; j++) {
      let dot = 0
      for (let i = k; i < m; i++) dot += u[i - k]! * a[i]![j]!
      const scale = (2 * dot) / beta
      for (let i = k; i < m; i++) a[i]![j]! -= scale * u[i - k]!
    }
    let dotB = 0
    for (let i = k; i < m; i++) dotB += u[i - k]! * b[i]!
    const scaleB = (2 * dotB) / beta
    for (let i = k; i < m; i++) b[i]! -= scaleB * u[i - k]!
  }
  const r00 = Math.abs(a[0]![0]!)
  const x: [number, number, number, number] = [0, 0, 0, 0]
  for (let k = 3; k >= 0; k--) {
    const diag = a[k]![k]!
    if (Math.abs(diag) <= Math.max(1e-12, r00 * 1e-10)) return null
    let sum = b[k]!
    for (let j = k + 1; j < 4; j++) sum -= a[k]![j]! * x[j]!
    x[k] = sum / diag
  }
  return x
}

interface FaceSample {
  index: number
  face: KernelShape
  center: Vec3
  normal: Vec3
  area: number
  bboxMin: Vec3
  bboxMax: Vec3
  vertices: Vec3[]
  edges: [Vec3, Vec3][]
}

interface PlanePatch {
  kind: 'plane'
  faceIndices: number[]
  origin: Vec3
  normal: Vec3
  uMin: number
  uMax: number
  vMin: number
  vMax: number
  residual: number
}

interface CylinderPatch {
  kind: 'cylinder'
  faceIndices: number[]
  axisPoint: Vec3
  axisDirection: Vec3
  radius: number
  normalSign: 1 | -1
  residual: number
}

interface SpherePatch {
  kind: 'sphere'
  faceIndices: number[]
  center: Vec3
  radius: number
  residual: number
}

type DetectedPatch = PlanePatch | CylinderPatch | SpherePatch

class MeshIndex {
  readonly samples: FaceSample[]
  private adjacency: Map<number, Set<number>> | null = null
  private midpointAdjacency: Map<number, [number, Vec3][]> | null = null

  constructor(samples: FaceSample[]) {
    this.samples = samples
  }

  static fromShape(mesh: KernelShape, ctx: KernelContext): MeshIndex {
    const { oc, replicad: r } = ctx
    const rawFaces: any[] = shapeKind(mesh.shape) === 'Face' ? [mesh.shape] : mesh.shape.faces
    const samples: FaceSample[] = rawFaces.map((rawFace, index) => {
      const wrappedFace = shapeValue(rawFace, 'Face')
      const uniqueVertices = new Map<string, Vec3>()
      const explorer = new oc.TopExp_Explorer(rawFace.wrapped, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
      try {
        while (explorer.More()) {
          const vShape = r.cast(explorer.Current()) as any
          const pt = vShape.asTuple() as Vec3
          vShape.delete()
          const key = vertexKey(pt)
          if (!uniqueVertices.has(key)) uniqueVertices.set(key, pt)
          explorer.Next()
        }
      } finally {
        explorer.delete()
      }
      const vertices = [...uniqueVertices.values()]
      const rawNormal = rawFace.normalAt().toTuple() as Vec3
      const normal = vLen(rawNormal) > EPS ? vNorm(rawNormal) : ([0, 0, 1] as Vec3)
      const isPlanarTriangle = vertices.length === 3 && String(rawFace.geomType ?? '').includes('PLANE')

      let center: Vec3
      let area: number
      let bboxMin: Vec3
      let bboxMax: Vec3
      let edges: [Vec3, Vec3][]

      if (isPlanarTriangle) {
        const [a, b, c] = vertices as [Vec3, Vec3, Vec3]
        center = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3]
        area = 0.5 * vLen(vCross(vSub(b, a), vSub(c, a)))
        bboxMin = [Math.min(a[0], b[0], c[0]), Math.min(a[1], b[1], c[1]), Math.min(a[2], b[2], c[2])]
        bboxMax = [Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1]), Math.max(a[2], b[2], c[2])]
        edges = [[a, b], [b, c], [c, a]]
      } else {
        try {
          const props = r.measureShapeSurfaceProperties(rawFace)
          center = (props.centerOfMass as Vec3) ?? meanVector(vertices)
        } catch {
          center = vertices.length ? meanVector(vertices) : [0, 0, 0]
        }
        area = r.measureArea(rawFace)
        const bounds = rawFace.boundingBox.bounds
        bboxMin = [...bounds[0]] as Vec3
        bboxMax = [...bounds[1]] as Vec3
        edges = rawFace.edges.map((e: any) => [e.startPoint.toTuple() as Vec3, e.endPoint.toTuple() as Vec3])
      }

      return { index, face: wrappedFace, center, normal, area, bboxMin, bboxMax, vertices, edges }
    })
    return new MeshIndex(samples)
  }

  ensureAdjacency(): Map<number, Set<number>> {
    if (this.adjacency) return this.adjacency
    const edgeToFaces = new Map<string, Set<number>>()
    for (const sample of this.samples) {
      for (const [a, b] of sample.edges) {
        const key = edgeKey(a, b)
        let bucket = edgeToFaces.get(key)
        if (!bucket) { bucket = new Set(); edgeToFaces.set(key, bucket) }
        bucket.add(sample.index)
      }
    }
    const adj = new Map<number, Set<number>>()
    for (let i = 0; i < this.samples.length; i++) adj.set(i, new Set())
    for (const indices of edgeToFaces.values()) {
      for (const idx of indices) {
        const neighbors = adj.get(idx)!
        for (const other of indices) if (other !== idx) neighbors.add(other)
      }
    }
    this.adjacency = adj
    return adj
  }

  ensureMidpointAdjacency(): Map<number, [number, Vec3][]> {
    if (this.midpointAdjacency) return this.midpointAdjacency
    const edgeToFaces = new Map<string, number[]>()
    const edgeMidpoints = new Map<string, Vec3>()
    for (const sample of this.samples) {
      for (const [a, b] of sample.edges) {
        const key = edgeKey(a, b)
        let list = edgeToFaces.get(key)
        if (!list) { list = []; edgeToFaces.set(key, list) }
        if (!list.includes(sample.index)) list.push(sample.index)
        if (!edgeMidpoints.has(key)) edgeMidpoints.set(key, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2])
      }
    }
    const adj = new Map<number, [number, Vec3][]>()
    for (let i = 0; i < this.samples.length; i++) adj.set(i, [])
    for (const [key, list] of edgeToFaces.entries()) {
      if (list.length !== 2) continue
      const [first, second] = list as [number, number]
      const mid = edgeMidpoints.get(key)!
      adj.get(first)!.push([second, mid])
      adj.get(second)!.push([first, mid])
    }
    for (const list of adj.values()) list.sort((a, b) => a[0] - b[0])
    this.midpointAdjacency = adj
    return adj
  }

  uniqueVertices(indices: Iterable<number>): Vec3[] {
    const map = new Map<string, Vec3>()
    for (const idx of indices) {
      for (const v of this.samples[idx]!.vertices) {
        const key = vertexKey(v)
        if (!map.has(key)) map.set(key, v)
      }
    }
    return [...map.values()]
  }
}

function connectedComponents(meshIndex: MeshIndex, allowed: Set<number>): number[][] {
  const adj = meshIndex.ensureAdjacency()
  const remaining = new Set(allowed)
  const components: number[][] = []
  for (const seed of allowed) {
    if (!remaining.has(seed)) continue
    remaining.delete(seed)
    const comp = [seed]
    const frontier = [seed]
    while (frontier.length) {
      const curr = frontier.pop()!
      for (const next of adj.get(curr)!) {
        if (!remaining.has(next)) continue
        remaining.delete(next)
        comp.push(next)
        frontier.push(next)
      }
    }
    comp.sort((a, b) => a - b)
    components.push(comp)
  }
  return components.sort((a, b) => b.length - a.length)
}

function bfsPatch(meshIndex: MeshIndex, seed: number, allowed: Set<number>, maxDepth: number): number[] {
  const adj = meshIndex.ensureAdjacency()
  const visited = new Set<number>([seed])
  const frontier: [number, number][] = [[seed, 0]]
  const patch: number[] = []
  for (let head = 0; head < frontier.length; head++) {
    const [faceIndex, depth] = frontier[head]!
    patch.push(faceIndex)
    if (depth >= maxDepth) continue
    for (const neighbor of adj.get(faceIndex)!) {
      if (visited.has(neighbor) || !allowed.has(neighbor)) continue
      visited.add(neighbor)
      frontier.push([neighbor, depth + 1])
    }
  }
  return patch
}

function circumradiusFromPoints(a: Vec3, b: Vec3, c: Vec3): number | null {
  const sideA = vLen(vSub(b, c)), sideB = vLen(vSub(a, c)), sideC = vLen(vSub(a, b))
  const areaTwice = vLen(vCross(vSub(b, a), vSub(c, a)))
  if (areaTwice <= EPS) return null
  return (sideA * sideB * sideC) / (2 * areaTwice)
}

function pickNonCollinearTriplet(points: Vec3[]): [Vec3, Vec3, Vec3] | null {
  for (let i = 0; i < points.length - 2; i++) {
    for (let j = i + 1; j < points.length - 1; j++) {
      for (let k = j + 1; k < points.length; k++) {
        if (vLen(vCross(vSub(points[j]!, points[i]!), vSub(points[k]!, points[i]!))) > EPS) {
          return [points[i]!, points[j]!, points[k]!]
        }
      }
    }
  }
  return null
}

function faceRadiusSignature(meshIndex: MeshIndex, faceIndex: number, allowed: Set<number>): number[] {
  const edgeAdj = meshIndex.ensureMidpointAdjacency()
  const sample = meshIndex.samples[faceIndex]!
  const estimates: number[] = []
  for (const [neighborIndex, midpoint] of edgeAdj.get(faceIndex)!) {
    if (!allowed.has(neighborIndex)) continue
    const neighbor = meshIndex.samples[neighborIndex]!
    const r = circumradiusFromPoints(sample.center, neighbor.center, midpoint)
    estimates.push(r ?? Infinity)
  }
  return estimates.sort((a, b) => a - b)
}

function relativeRadiusSpread(signature: number[]): number {
  const finite = signature.filter(Number.isFinite)
  if (finite.length < 3) return Infinity
  const low = finite[0]!, mid = finite[finite.length >> 1]!, high = finite[finite.length - 1]!
  if (mid <= EPS) return Infinity
  return (high - low) / mid
}

function bboxesOverlap(min1: Vec3, max1: Vec3, min2: Vec3, max2: Vec3, tol = 0): boolean {
  return !(
    max1[0] < min2[0] - tol || max2[0] < min1[0] - tol
    || max1[1] < min2[1] - tol || max2[1] < min1[1] - tol
    || max1[2] < min2[2] - tol || max2[2] < min1[2] - tol
  )
}

function detectPlanesFromCleanProxy(mesh: KernelShape, meshIndex: MeshIndex, shapeScale: number, ctx: KernelContext): PlanePatch[] {
  const planeTolerance = shapeScale * 0.002
  const bboxTolerance = shapeScale * 0.002
  const insideTolerance = shapeScale * 0.002
  const r = ctx.replicad

  let cleaned: any
  try {
    cleaned = mesh.shape.clone().simplify()
  } catch {
    return []
  }

  try {
    const cleanedFaces: any[] = shapeKind(cleaned) === 'Face' ? [cleaned] : cleaned.faces
    const candidates = cleanedFaces
      .filter(f => String(f.geomType ?? '').includes('PLANE') && f.edges.length >= 4)
      .map(f => ({ face: f, area: r.measureArea(f) }))
    if (!candidates.length) return []
    const maxArea = Math.max(...candidates.map(c => c.area))
    const proxyFaces = candidates.filter(c => c.area >= maxArea * 0.5)

    const patches: PlanePatch[] = []
    for (const { face: proxyFace } of proxyFaces) {
      const rawNormal = proxyFace.normalAt().toTuple() as Vec3
      if (vLen(rawNormal) <= EPS) continue
      const proxyNormal = canonicalizeDirection(rawNormal)
      const proxyCenter = (r.measureShapeSurfaceProperties(proxyFace).centerOfMass ?? proxyFace.center.toTuple()) as Vec3
      const bounds = proxyFace.boundingBox.bounds
      const proxyMin = [...bounds[0]] as Vec3, proxyMax = [...bounds[1]] as Vec3

      const matchedIndices: number[] = []
      const distances: number[] = []
      for (const sample of meshIndex.samples) {
        if (1 - Math.abs(vDot(sample.normal, proxyNormal)) > 1e-3) continue
        const distance = Math.abs(vDot(vSub(sample.center, proxyCenter), proxyNormal))
        if (distance > planeTolerance) continue
        if (!bboxesOverlap(sample.bboxMin, sample.bboxMax, proxyMin, proxyMax, bboxTolerance)) continue
        const vtx = r.makeVertex(sample.center)
        let inside = false
        try {
          inside = r.measureDistanceBetween(proxyFace, vtx) <= insideTolerance
        } finally {
          vtx.delete()
        }
        if (!inside) continue
        matchedIndices.push(sample.index)
        distances.push(distance)
      }
      if (matchedIndices.length < 2) continue
      const vertices = meshIndex.uniqueVertices(matchedIndices)
      const [uVec, vVec] = planeBasis(proxyNormal)
      const uValues = vertices.map(v => vDot(vSub(v, proxyCenter), uVec))
      const vValues = vertices.map(v => vDot(vSub(v, proxyCenter), vVec))
      patches.push({
        kind: 'plane',
        faceIndices: matchedIndices,
        origin: proxyCenter,
        normal: proxyNormal,
        uMin: Math.min(...uValues),
        uMax: Math.max(...uValues),
        vMin: Math.min(...vValues),
        vMax: Math.max(...vValues),
        residual: meanScalar(distances),
      })
    }
    return patches
  } finally {
    try { cleaned.delete() } catch {}
  }
}

function buildPlanePatch(meshIndex: MeshIndex, faceIndices: number[], shapeScale: number): PlanePatch | null {
  if (faceIndices.length < 2) return null
  const vertices = meshIndex.uniqueVertices(faceIndices)
  if (vertices.length < 3) return null
  const [origin, rawNormal] = fitPlaneToPoints(vertices)
  const normal = canonicalizeDirection(rawNormal)
  const distances = vertices.map(pt => Math.abs(vDot(vSub(pt, origin), normal)))
  if (Math.max(...distances) > shapeScale * 0.003) return null
  for (const idx of faceIndices) {
    if (1 - Math.abs(vDot(meshIndex.samples[idx]!.normal, normal)) > 0.01) return null
  }
  const [uVec, vVec] = planeBasis(normal)
  const uValues = vertices.map(v => vDot(vSub(v, origin), uVec))
  const vValues = vertices.map(v => vDot(vSub(v, origin), vVec))
  return {
    kind: 'plane',
    faceIndices: [...faceIndices],
    origin,
    normal,
    uMin: Math.min(...uValues),
    uMax: Math.max(...uValues),
    vMin: Math.min(...vValues),
    vMax: Math.max(...vValues),
    residual: distances.length ? meanScalar(distances) : 0,
  }
}

function detectPlanesFromNormals(meshIndex: MeshIndex, blocked: Set<number>, shapeScale: number): PlanePatch[] {
  const remaining = new Set<number>()
  for (let i = 0; i < meshIndex.samples.length; i++) if (!blocked.has(i)) remaining.add(i)

  const normalGroups = new Map<string, Set<number>>()
  for (const idx of remaining) {
    const n = canonicalizeDirection(meshIndex.samples[idx]!.normal)
    const key = `${Math.round(n[0] * 1000)},${Math.round(n[1] * 1000)},${Math.round(n[2] * 1000)}`
    let group = normalGroups.get(key)
    if (!group) { group = new Set(); normalGroups.set(key, group) }
    group.add(idx)
  }

  const allComponents: number[][] = []
  for (const group of normalGroups.values()) allComponents.push(...connectedComponents(meshIndex, group))
  allComponents.sort((a, b) => b.length - a.length)

  const patches: PlanePatch[] = []
  for (const rawComp of allComponents) {
    const comp = rawComp.filter(i => remaining.has(i))
    if (comp.length < 2) continue
    if (comp.length === 2) {
      const areaSum = meshIndex.samples[comp[0]!]!.area + meshIndex.samples[comp[1]!]!.area
      if (areaSum < (shapeScale ** 2) * 0.05) continue
    }
    const patch = buildPlanePatch(meshIndex, comp, shapeScale)
    if (!patch) continue
    patches.push(patch)
    for (const i of patch.faceIndices) remaining.delete(i)
  }
  return patches
}

function cylinderFaceError(sample: FaceSample, patch: CylinderPatch, shapeScale: number): number | null {
  const offset = vSub(sample.center, patch.axisPoint)
  const radial = vSub(offset, vScale(patch.axisDirection, vDot(offset, patch.axisDirection)))
  const rLen = vLen(radial)
  if (rLen <= EPS) return null
  const radiusError = Math.abs(rLen - patch.radius)
  const normalError = 1 - Math.abs(vDot(vScale(radial, 1 / rLen), sample.normal))
  const radiusTolerance = Math.max(shapeScale * 0.01, patch.radius * 0.02)
  if (radiusError > radiusTolerance || normalError > 0.03) return null
  return radiusError / Math.max(radiusTolerance, EPS) + normalError / 0.03
}

function sphereFaceError(sample: FaceSample, patch: SpherePatch, shapeScale: number): number | null {
  const radial = vSub(patch.center, sample.center)
  const rLen = vLen(radial)
  if (rLen <= EPS) return null
  const radiusError = Math.abs(rLen - patch.radius)
  const normalError = 1 - Math.abs(vDot(vScale(radial, 1 / rLen), sample.normal))
  const radiusTolerance = Math.max(shapeScale * 0.01, patch.radius * 0.02)
  if (radiusError > radiusTolerance) return null
  if (normalError > 0.03) {
    // UV-sphere pole cap triangles have wider centroid-to-normal skew despite exact spherical vertices
    const allVerticesOnSphere = sample.vertices.length >= 3
      && sample.vertices.every(v => Math.abs(vLen(vSub(patch.center, v)) - patch.radius) <= radiusTolerance * 0.5)
    if (!allVerticesOnSphere || normalError > 0.08) return null
  }
  return radiusError / Math.max(radiusTolerance, EPS) + normalError / 0.03
}

function growCurvedPatch<T extends CylinderPatch | SpherePatch>(
  meshIndex: MeshIndex,
  patch: T,
  allowed: Set<number>,
  shapeScale: number,
): T {
  const adj = meshIndex.ensureAdjacency()
  const claimed = new Set(patch.faceIndices.filter(i => allowed.has(i)))
  const frontier = [...claimed]
  while (frontier.length) {
    const faceIndex = frontier.pop()!
    for (const neighbor of adj.get(faceIndex)!) {
      if (claimed.has(neighbor) || !allowed.has(neighbor)) continue
      const sample = meshIndex.samples[neighbor]!
      const score = patch.kind === 'cylinder'
        ? cylinderFaceError(sample, patch, shapeScale)
        : sphereFaceError(sample, patch, shapeScale)
      if (score === null) continue
      claimed.add(neighbor)
      frontier.push(neighbor)
    }
  }
  const ordered = [...claimed].sort((a, b) => a - b)
  if (patch.kind === 'cylinder') {
    const radii: number[] = [], residuals: number[] = []
    for (const idx of ordered) {
      const sample = meshIndex.samples[idx]!
      const offset = vSub(sample.center, patch.axisPoint)
      const radial = vSub(offset, vScale(patch.axisDirection, vDot(offset, patch.axisDirection)))
      const rLen = vLen(radial)
      if (rLen <= EPS) continue
      radii.push(rLen)
      residuals.push(1 - Math.abs(vDot(vScale(radial, 1 / rLen), sample.normal)))
    }
    return {
      ...patch,
      faceIndices: ordered,
      radius: radii.length ? meanScalar(radii) : patch.radius,
      residual: residuals.length ? meanScalar(residuals) : patch.residual,
    } as T
  }
  const radii: number[] = [], residuals: number[] = []
  for (const idx of ordered) {
    const sample = meshIndex.samples[idx]!
    const radial = vSub(patch.center, sample.center)
    const rLen = vLen(radial)
    if (rLen <= EPS) continue
    radii.push(rLen)
    residuals.push(1 - Math.abs(vDot(vScale(radial, 1 / rLen), sample.normal)))
  }
  return {
    ...patch,
    faceIndices: ordered,
    radius: radii.length ? meanScalar(radii) : patch.radius,
    residual: residuals.length ? meanScalar(residuals) : patch.residual,
  } as T
}

function fitLocalSphere(samples: FaceSample[], shapeScale: number): SpherePatch | null {
  if (samples.length < 4) return null
  // Shift coordinates around sample mean for optimal conditioning
  const origin = meanVector(samples.map(s => s.center))
  const rows: [number, number, number, number][] = []
  const rhs: number[] = []
  for (const sample of samples) {
    const x = sample.center[0] - origin[0], y = sample.center[1] - origin[1], z = sample.center[2] - origin[2]
    rows.push([x, y, z, 1])
    rhs.push(-(x * x + y * y + z * z))
  }
  const coeffs = solveLeastSquares4(rows, rhs)
  if (!coeffs) return null
  const localCenter: Vec3 = [-coeffs[0] / 2, -coeffs[1] / 2, -coeffs[2] / 2]
  const radiusSq = vDot(localCenter, localCenter) - coeffs[3]
  if (radiusSq <= EPS) return null
  const center = vAdd(origin, localCenter)

  const radii: number[] = [], normalErrors: number[] = []
  for (const sample of samples) {
    const radial = vSub(center, sample.center)
    const rLen = vLen(radial)
    if (rLen <= EPS) continue
    radii.push(rLen)
    normalErrors.push(1 - Math.abs(vDot(vScale(radial, 1 / rLen), sample.normal)))
  }
  if (radii.length < 4) return null
  const radius = meanScalar(radii)
  if (radius <= EPS || radius > shapeScale) return null
  const radiusStd = stdScalar(radii)
  const normalError = normalErrors.length ? meanScalar(normalErrors) : 0
  const residual = meanScalar(radii.map(r => Math.abs(r - radius)))
  if (radiusStd / Math.max(radius, EPS) > 0.2 || normalError > 0.08) return null
  return {
    kind: 'sphere',
    faceIndices: samples.map(s => s.index).sort((a, b) => a - b),
    center,
    radius,
    residual,
  }
}

function detectSpheres(meshIndex: MeshIndex, blocked: Set<number>, shapeScale: number): SpherePatch[] {
  const remaining = new Set<number>()
  for (let i = 0; i < meshIndex.samples.length; i++) if (!blocked.has(i)) remaining.add(i)

  const sphereLike = new Set<number>()
  for (const faceIndex of remaining) {
    const sig = faceRadiusSignature(meshIndex, faceIndex, remaining)
    if (sig.length && relativeRadiusSpread(sig) <= 0.2) sphereLike.add(faceIndex)
  }

  const patches: SpherePatch[] = []
  for (const comp of connectedComponents(meshIndex, sphereLike)) {
    const active = comp.filter(i => remaining.has(i))
    if (active.length < 6) continue
    const patch = fitLocalSphere(active.map(i => meshIndex.samples[i]!), shapeScale)
    if (!patch) continue
    const grown = growCurvedPatch(meshIndex, patch, remaining, shapeScale)
    if (grown.faceIndices.length < 6) continue
    patches.push(grown)
    for (const i of grown.faceIndices) remaining.delete(i)
  }

  // Suppress duplicate spheres
  const centerTol = shapeScale * 0.03
  const kept: SpherePatch[] = []
  const sorted = [...patches].sort((a, b) => a.residual - b.residual || b.faceIndices.length - a.faceIndices.length)
  for (const patch of sorted) {
    const setA = new Set(patch.faceIndices)
    const duplicate = kept.some(k => {
      const shift = vLen(vSub(patch.center, k.center))
      const rDelta = Math.abs(patch.radius - k.radius) / Math.max(patch.radius, k.radius, EPS)
      let overlapCount = 0
      for (const idx of k.faceIndices) if (setA.has(idx)) overlapCount++
      const overlap = overlapCount / Math.max(1, Math.min(patch.faceIndices.length, k.faceIndices.length))
      return shift <= centerTol && rDelta <= 0.1 && overlap >= 0.5
    })
    if (!duplicate) kept.push(patch)
  }
  return kept
}

function intersect2DLines(pa: Vec2, da: Vec2, pb: Vec2, db: Vec2): Vec2 | null {
  const det = db[0] * da[1] - da[0] * db[1]
  if (Math.abs(det) <= EPS) return null
  const dx = pb[0] - pa[0], dy = pb[1] - pa[1]
  const scaleA = (db[0] * dy - db[1] * dx) / det
  return [pa[0] + scaleA * da[0], pa[1] + scaleA * da[1]]
}

function fitLocalCylinder(samples: FaceSample[], shapeScale: number): CylinderPatch | null {
  const axisSamples = evenlySpacedSubset(samples, 64)
  const records: { pair: [number, number]; dir: Vec3 }[] = []
  for (let i = 0; i < axisSamples.length - 1; i++) {
    for (let j = i + 1; j < axisSamples.length; j++) {
      const cr = vCross(axisSamples[i]!.normal, axisSamples[j]!.normal)
      if (vLen(cr) <= 1e-3) continue
      records.push({ pair: [axisSamples[i]!.index, axisSamples[j]!.index], dir: canonicalizeDirection(cr) })
    }
  }
  if (!records.length) return null

  const masks = clusterUnitVectors(records.map(r => r.dir), 0.03, 4)
  if (!masks.length) return null
  let bestMask = masks[0]!, bestCount = bestMask.filter(Boolean).length
  for (const m of masks.slice(1)) {
    const c = m.filter(Boolean).length
    if (c > bestCount) { bestMask = m; bestCount = c }
  }
  const clusterRecords = records.filter((_, i) => bestMask[i])
  const faceSet = new Set<number>()
  for (const rec of clusterRecords) { faceSet.add(rec.pair[0]); faceSet.add(rec.pair[1]) }
  if (faceSet.size < 4) return null

  const faceGroup = samples.filter(s => faceSet.has(s.index))
  const axisDirection = canonicalizeDirection(meanVector(clusterRecords.map(r => r.dir)))
  const [uVec, vVec] = planeBasis(axisDirection)

  const centerSamples = evenlySpacedSubset(faceGroup, 64)
  const points2d: Vec2[] = [], normals2d: Vec2[] = [], axisCoords: number[] = []
  for (const sample of centerSamples) {
    const nx = vDot(sample.normal, uVec), ny = vDot(sample.normal, vVec)
    const nLen = Math.hypot(nx, ny)
    if (nLen <= 1e-3) continue
    points2d.push([vDot(sample.center, uVec), vDot(sample.center, vVec)])
    normals2d.push([nx / nLen, ny / nLen])
    axisCoords.push(vDot(sample.center, axisDirection))
  }
  if (points2d.length < 4) return null

  const intersections2d: Vec2[] = []
  for (let i = 0; i < points2d.length - 1; i++) {
    for (let j = i + 1; j < points2d.length; j++) {
      const hit = intersect2DLines(points2d[i]!, normals2d[i]!, points2d[j]!, normals2d[j]!)
      if (hit) intersections2d.push(hit)
    }
  }
  if (intersections2d.length < 4) return null

  const pointMasks = clusterPoints2D(intersections2d, shapeScale * 0.03, 4)
  if (!pointMasks.length) return null
  let bestPointMask = pointMasks[0]!, bestPointCount = bestPointMask.filter(Boolean).length
  for (const m of pointMasks.slice(1)) {
    const c = m.filter(Boolean).length
    if (c > bestPointCount) { bestPointMask = m; bestPointCount = c }
  }
  const bestPoints = intersections2d.filter((_, i) => bestPointMask[i])
  const cx2d = meanScalar(bestPoints.map(p => p[0])), cy2d = meanScalar(bestPoints.map(p => p[1]))
  const axisPoint = vAdd(vAdd(vScale(uVec, cx2d), vScale(vVec, cy2d)), vScale(axisDirection, meanScalar(axisCoords)))

  const radii: number[] = [], residuals: number[] = [], signedAlignments: number[] = []
  for (const sample of faceGroup) {
    const offset = vSub(sample.center, axisPoint)
    const radial = vSub(offset, vScale(axisDirection, vDot(offset, axisDirection)))
    const rLen = vLen(radial)
    if (rLen <= EPS) continue
    radii.push(rLen)
    const signed = vDot(vScale(radial, 1 / rLen), sample.normal)
    signedAlignments.push(signed)
    residuals.push(1 - Math.abs(signed))
  }
  if (!radii.length) return null
  const radius = meanScalar(radii)
  if (radius <= EPS || radius > shapeScale) return null
  const residual = residuals.length ? meanScalar(residuals) : 0
  if (stdScalar(radii) / Math.max(radius, EPS) > 0.15 || residual > 0.05) return null
  return {
    kind: 'cylinder',
    faceIndices: [...faceSet].sort((a, b) => a - b),
    axisPoint,
    axisDirection,
    radius,
    normalSign: meanScalar(signedAlignments) >= 0 ? 1 : -1,
    residual,
  }
}

function validateBoundedCylinder(patch: CylinderPatch, vertices: Vec3[], shapeScale: number): boolean {
  if (vertices.length < 6) return false
  const radialDistances: number[] = []
  for (const v of vertices) {
    const offset = vSub(v, patch.axisPoint)
    const radial = vSub(offset, vScale(patch.axisDirection, vDot(offset, patch.axisDirection)))
    const rLen = vLen(radial)
    if (rLen > EPS) radialDistances.push(rLen)
  }
  if (!radialDistances.length) return false
  const radiusTol = Math.max(shapeScale * 0.01, patch.radius * 0.02)
  const rMean = meanScalar(radialDistances), rStd = stdScalar(radialDistances)
  if (Math.abs(rMean - patch.radius) > radiusTol) return false
  if (rStd / Math.max(rMean, EPS) > 0.08) return false

  const center = meanVector(vertices)
  const negBin: Vec3[] = [], posBin: Vec3[] = []
  for (const v of vertices) {
    if (vDot(vSub(v, center), patch.axisDirection) < 0) negBin.push(v)
    else posBin.push(v)
  }
  if (negBin.length < 3 || posBin.length < 3) return false
  if (negBin.length / vertices.length < 0.35 || posBin.length / vertices.length < 0.35) return false

  const planeTol = shapeScale * 0.004
  const endNormals: Vec3[] = [], endRadii: number[] = []
  for (const bin of [negBin, posBin]) {
    const [pOrigin, pNormal] = fitPlaneToPoints(bin)
    const dists = bin.map(pt => Math.abs(vDot(vSub(pt, pOrigin), pNormal)))
    if (Math.max(...dists) > planeTol || meanScalar(dists) > planeTol / 2) return false
    endNormals.push(pNormal)
    const triplet = pickNonCollinearTriplet(bin)
    if (!triplet) return false
    const endR = circumradiusFromPoints(triplet[0], triplet[1], triplet[2])
    if (endR === null || endR <= EPS) return false
    endRadii.push(endR)
  }
  if (Math.abs(Math.abs(vDot(endNormals[0]!, endNormals[1]!)) - 1) > 0.02) return false
  const meanEndR = meanScalar(endRadii)
  if (meanEndR <= EPS) return false
  if (Math.max(...endRadii.map(r => Math.abs(r - meanEndR))) / meanEndR > 0.12) return false
  if (Math.max(...radialDistances.map(r => Math.abs(r - meanEndR))) / meanEndR > 0.2) return false
  return true
}

function finalizeCylinderPatch(
  meshIndex: MeshIndex,
  patch: CylinderPatch,
  remaining: Set<number>,
  shapeScale: number,
  requireBounded: boolean,
): CylinderPatch | null {
  let grown = growCurvedPatch(meshIndex, patch, remaining, shapeScale)
  if (grown.faceIndices.length < 4) return null
  let grownSamples = grown.faceIndices.map(i => meshIndex.samples[i]!)
  const refit = fitLocalCylinder(grownSamples, shapeScale)
  if (refit) {
    grown = growCurvedPatch(meshIndex, refit, remaining, shapeScale)
    if (grown.faceIndices.length < 4) return null
    grownSamples = grown.faceIndices.map(i => meshIndex.samples[i]!)
  }
  if (requireBounded) {
    if (!validateBoundedCylinder(grown, meshIndex.uniqueVertices(grown.faceIndices), shapeScale)) return null
  } else {
    const sphereFit = fitLocalSphere(grownSamples, shapeScale)
    if (sphereFit && sphereFit.residual <= grown.residual * 0.35) return null
  }
  return grown
}

function mergeEquivalentCylinders(meshIndex: MeshIndex, patches: CylinderPatch[], shapeScale: number): CylinderPatch[] {
  const groups: CylinderPatch[][] = []
  for (const patch of patches) {
    let placed = false
    for (const group of groups) {
      const rep = group[0]!
      const dot = Math.min(1, Math.max(-1, Math.abs(vDot(canonicalizeDirection(rep.axisDirection), canonicalizeDirection(patch.axisDirection)))))
      const angle = Math.acos(dot)
      const avgDir = canonicalizeDirection(meanVector([canonicalizeDirection(rep.axisDirection), canonicalizeDirection(patch.axisDirection)]))
      const delta = vSub(patch.axisPoint, rep.axisPoint)
      const shift = vLen(vSub(delta, vScale(avgDir, vDot(delta, avgDir))))
      const rRatio = Math.abs(rep.radius - patch.radius) / Math.max(rep.radius, patch.radius, EPS)
      if (angle <= 0.04 && shift <= shapeScale * 0.015 && rRatio <= 0.12) {
        group.push(patch)
        placed = true
        break
      }
    }
    if (!placed) groups.push([patch])
  }

  const merged: CylinderPatch[] = []
  for (const group of groups) {
    if (group.length === 1) {
      merged.push(group[0]!)
      continue
    }
    const indexSet = new Set<number>()
    for (const p of group) for (const idx of p.faceIndices) indexSet.add(idx)
    const faceIndices = [...indexSet].sort((a, b) => a - b)
    const axisDirection = canonicalizeDirection(meanVector(group.map(p => p.axisDirection)))
    const axisPoint = meanVector(group.map(p => p.axisPoint))
    const radii: number[] = [], residuals: number[] = []
    for (const idx of faceIndices) {
      const sample = meshIndex.samples[idx]!
      const offset = vSub(sample.center, axisPoint)
      const radial = vSub(offset, vScale(axisDirection, vDot(offset, axisDirection)))
      const rLen = vLen(radial)
      if (rLen <= EPS) continue
      radii.push(rLen)
      residuals.push(1 - Math.abs(vDot(vScale(radial, 1 / rLen), sample.normal)))
    }
    if (!radii.length) continue
    const weightedSign = group.reduce((sum, p) => sum + p.normalSign * p.faceIndices.length, 0)
    merged.push({
      kind: 'cylinder',
      faceIndices,
      axisPoint,
      axisDirection,
      radius: meanScalar(radii),
      normalSign: weightedSign >= 0 ? 1 : -1,
      residual: residuals.length ? meanScalar(residuals) : meanScalar(group.map(p => p.residual)),
    })
  }
  return merged
}

function detectCylinders(meshIndex: MeshIndex, blocked: Set<number>, shapeScale: number): CylinderPatch[] {
  const remaining = new Set<number>()
  for (let i = 0; i < meshIndex.samples.length; i++) if (!blocked.has(i)) remaining.add(i)
  const patches: CylinderPatch[] = []

  // Group by rounded triangle area first
  const byArea = new Map<number, Set<number>>()
  for (const idx of remaining) {
    const key = Math.round(meshIndex.samples[idx]!.area * 1e5)
    let bucket = byArea.get(key)
    if (!bucket) { bucket = new Set(); byArea.set(key, bucket) }
    bucket.add(idx)
  }
  const areaGroups = [...byArea.values()].sort((a, b) => b.size - a.size)
  for (const areaGroup of areaGroups) {
    for (const comp of connectedComponents(meshIndex, areaGroup)) {
      const active = comp.filter(i => remaining.has(i))
      if (active.length < 4) continue
      const fit = fitLocalCylinder(active.map(i => meshIndex.samples[i]!), shapeScale)
      if (!fit) continue
      const finalized = finalizeCylinderPatch(meshIndex, fit, remaining, shapeScale, true)
      if (!finalized) continue
      patches.push(finalized)
      for (const i of finalized.faceIndices) remaining.delete(i)
    }
  }

  // Local cylinder seed growth
  const cylinderLike: number[] = []
  for (const faceIndex of remaining) {
    const finite = faceRadiusSignature(meshIndex, faceIndex, remaining).filter(Number.isFinite)
    if (finite.length < 2) continue
    if (finite.length === 2) {
      const [low, high] = finite as [number, number]
      if (low > EPS && (high > EPS ? high / low : 0) >= 1.5) cylinderLike.push(faceIndex)
      continue
    }
    const [low, mid, high] = finite as [number, number, number]
    if (low <= EPS || mid <= EPS) continue
    if (Math.abs(mid - low) / mid <= 0.35 && (high > EPS ? high / mid : 0) >= 1.5) cylinderLike.push(faceIndex)
  }
  cylinderLike.sort((a, b) => a - b)

  const triedSeeds = new Set<number>()
  for (const seed of cylinderLike) {
    if (!remaining.has(seed) || triedSeeds.has(seed)) continue
    triedSeeds.add(seed)
    const localIndices = bfsPatch(meshIndex, seed, remaining, 2)
    if (localIndices.length < 4) continue
    const fit = fitLocalCylinder(localIndices.map(i => meshIndex.samples[i]!), shapeScale)
    if (!fit) continue
    const finalized = finalizeCylinderPatch(meshIndex, fit, remaining, shapeScale, false)
    if (!finalized) continue
    patches.push(finalized)
    for (const i of finalized.faceIndices) remaining.delete(i)
  }

  return mergeEquivalentCylinders(meshIndex, patches, shapeScale)
}

function buildPlaneFace(patch: PlanePatch, ctx: KernelContext): KernelShape {
  const uSize = patch.uMax - patch.uMin, vSize = patch.vMax - patch.vMin
  const uCenter = (patch.uMin + patch.uMax) / 2, vCenter = (patch.vMin + patch.vMax) / 2
  const [uVec] = planeBasis(patch.normal)
  const pln = new KernelPlane(patch.origin, uVec, patch.normal)
  const rect = ctx.invoke('Rectangle', [uSize, vSize])
  const shifted = applyLocation(rect, new KernelLocation([uCenter, vCenter, 0]), ctx)
  const placed = applyLocation(shifted, pln.location, ctx)
  const rawFace = shapeKind(placed.shape) === 'Face' ? placed.shape : placed.shape.faces[0]
  if (!rawFace) throw new Error('Expected Face while building plane primitive')
  return shapeValue(rawFace, 'Face')
}

function buildCylinderFace(patch: CylinderPatch, meshIndex: MeshIndex, ctx: KernelContext): KernelShape {
  const vertices = meshIndex.uniqueVertices(patch.faceIndices)
  const axisValues = vertices.map(v => vDot(vSub(v, patch.axisPoint), patch.axisDirection))
  const radialDistances: number[] = []
  for (const v of vertices) {
    const offset = vSub(v, patch.axisPoint)
    const radial = vSub(offset, vScale(patch.axisDirection, vDot(offset, patch.axisDirection)))
    if (vLen(radial) > EPS) radialDistances.push(vLen(radial))
  }
  const axisMin = Math.min(...axisValues), axisMax = Math.max(...axisValues)
  const radius = medianScalar(radialDistances)
  const baseOrigin = vAdd(patch.axisPoint, vScale(patch.axisDirection, axisMin))
  const pln = new KernelPlane(baseOrigin, null, patch.axisDirection)
  const cyl = applyLocation(ctx.invoke('Cylinder', [radius, axisMax - axisMin], { align: null }), pln.location, ctx)
  const cylFace = cyl.shape.faces.find((f: any) => String(f.geomType ?? '').replace('CYLINDRE', 'CYLINDER').includes('CYLINDER'))
  if (!cylFace) throw new Error('Expected cylindrical face while building cylinder primitive')
  const oriented = patch.normalSign > 0 ? cylFace : cylFace.flipOrientation()
  return Object.assign(shapeValue(oriented, 'Face'), { location: pln.location })
}

function buildSphereFace(patch: SpherePatch, meshIndex: MeshIndex, ctx: KernelContext): KernelShape {
  const vertices = meshIndex.uniqueVertices(patch.faceIndices)
  const radius = medianScalar(vertices.map(v => vLen(vSub(v, patch.center))))
  const sph = applyLocation(ctx.invoke('Sphere', [radius]), new KernelLocation(patch.center), ctx)
  const sphFace = shapeKind(sph.shape) === 'Face' ? sph.shape : sph.shape.faces[0]
  if (!sphFace) throw new Error('Expected Face while building sphere primitive')
  return shapeValue(sphFace, 'Face')
}

interface PlaneConfig {
  z: Vec3
  x: Vec3
  name: string
  sign: 1 | -1
  offset: (x: number, y: number, z: number) => number
  pos: (x: number, y: number, z: number) => [number, number]
}

const PLANE_CONFIGS: PlaneConfig[] = [
  { z: [0, 0, 1], x: [1, 0, 0], name: 'Plane.XY', sign: 1, offset: (_x, _y, z) => z, pos: (x, y) => [x, y] },
  { z: [0, 0, -1], x: [0, 1, 0], name: 'Plane.YX', sign: -1, offset: (_x, _y, z) => z, pos: (y, x) => [x, y] },
  { z: [0, 1, 0], x: [0, 0, 1], name: 'Plane.ZX', sign: 1, offset: (_x, y) => y, pos: (x, _y, z) => [z, x] },
  { z: [0, -1, 0], x: [1, 0, 0], name: 'Plane.XZ', sign: -1, offset: (_x, y) => y, pos: (x, _y, z) => [x, z] },
  { z: [1, 0, 0], x: [0, 1, 0], name: 'Plane.YZ', sign: 1, offset: x => x, pos: (_x, y, z) => [y, z] },
  { z: [-1, 0, 0], x: [0, 0, 1], name: 'Plane.ZY', sign: -1, offset: x => x, pos: (_x, y, z) => [z, y] },
]

function fmtOffset(base: string, val: number): string {
  return Math.abs(val) < CODE_TOLERANCE ? `${base} * ` : `${base}.offset(${formatG(val, 6)}) * `
}

function fmtPos(a: number, b: number): string {
  return Math.abs(a) < CODE_TOLERANCE && Math.abs(b) < CODE_TOLERANCE ? '' : `Pos(${formatG(a, 6)}, ${formatG(b, 6)}) * `
}

function planeSortKey(code: string): [string, number] {
  const name = code.match(/^(Plane\.\w+|Location)/)?.[1] ?? 'ZZZ'
  const offsetMatch = code.match(/\.offset\(([^)]+)\)/)
  return [name, offsetMatch ? Number(offsetMatch[1]) : 0]
}

function primitiveToCode(primitive: KernelShape, ctx: KernelContext): string {
  const { oc, replicad: r } = ctx
  const rawFace: any = primitive.shape
  const geom = String(rawFace.geomType ?? '').replace('CYLINDRE', 'CYLINDER').replace(/_(CURVE|SURFACE)$/, '')

  if (geom === 'PLANE') {
    const rawNormal = rawFace.normalAt().toTuple() as Vec3
    const zDir = vNorm(rawNormal)
    const center = (r.measureShapeSurfaceProperties(rawFace).centerOfMass ?? rawFace.center.toTuple()) as Vec3
    const cfg = PLANE_CONFIGS.find(c => vDot(zDir, c.z) > 1 - CODE_TOLERANCE)
    let pln = cfg ? new KernelPlane(center, cfg.x, cfg.z) : new KernelPlane(center, null, zDir)

    // Transform vertices to pln local coordinates
    const localPts: Vec3[] = []
    const explorer = new oc.TopExp_Explorer(rawFace.wrapped, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
    try {
      while (explorer.More()) {
        const vShape = r.cast(explorer.Current()) as any
        const worldPt = vShape.asTuple() as Vec3
        vShape.delete()
        const rel = vSub(worldPt, pln.origin.toTuple())
        localPts.push([vDot(rel, pln.x_dir.toTuple()), vDot(rel, pln.y_dir.toTuple()), 0])
        explorer.Next()
      }
    } finally {
      explorer.delete()
    }

    const minX = Math.min(...localPts.map(p => p[0]))
    const minXGroup = localPts.filter(p => Math.abs(p[0] - minX) < 1e-6).sort((a, b) => a[1] - b[1])
    const localOrigin = minXGroup[0] ?? [0, 0, 0]
    const globalOrigin = vAdd(
      vAdd(pln.origin.toTuple(), vScale(pln.x_dir.toTuple(), localOrigin[0])),
      vScale(pln.y_dir.toTuple(), localOrigin[1]),
    )
    pln = new KernelPlane(globalOrigin, pln.x_dir, pln.z_dir)

    const maxX = Math.max(...localPts.map(p => p[0])), minY = Math.min(...localPts.map(p => p[1])), maxY = Math.max(...localPts.map(p => p[1]))
    let w = maxX - minX, h = maxY - minY
    const testRect = applyLocation(ctx.invoke('Rectangle', [w, h], { align: ['MIN', 'MIN'] }), pln.location, ctx)
    const common = new oc.BRepAlgoAPI_Common(testRect.shape.wrapped, rawFace.wrapped)
    try {
      const commonShape = r.cast(common.Shape())
      const commonArea = commonShape.isNull ? 0 : r.measureArea(commonShape as any)
      const primArea = r.measureArea(rawFace)
      if (Math.abs(commonArea - primArea) > CODE_TOLERANCE) [w, h] = [h, w]
      commonShape.delete()
    } finally {
      common.delete()
    }

    const round6 = (d: number) => Math.round(d * 1e6) / 1e6
    const [ox, oy, oz] = pln.origin.toTuple().map(round6) as Vec3
    const plnStr = cfg ? fmtOffset(cfg.name, cfg.sign * cfg.offset(ox, oy, oz)) : ''
    const posStr = cfg ? fmtPos(...cfg.pos(ox, oy, oz)) : `Location${formatLocG(pln.location, 6)} * `
    return `${plnStr}${posStr}Rectangle(${formatG(w, 6)}, ${formatG(h, 6)}, align=Align.MIN)`
  }

  if (geom === 'CYLINDER') {
    const adaptor: any = rawFace._geomAdaptor()
    let axisOrigin: Vec3
    let axisDir: Vec3
    let radius: number
    try {
      const cyl = adaptor.Cylinder(), ax = cyl.Axis(), loc = ax.Location(), dir = ax.Direction()
      try {
        axisOrigin = [loc.X(), loc.Y(), loc.Z()]
        axisDir = vNorm([dir.X(), dir.Y(), dir.Z()])
        radius = cyl.Radius()
      } finally {
        dir.delete(); loc.delete(); ax.delete(); cyl.delete()
      }
    } finally {
      adaptor.delete()
    }

    const cfg = PLANE_CONFIGS.find(c => vDot(axisDir, c.z) > 1 - CODE_TOLERANCE)
    const pln = cfg ? new KernelPlane(axisOrigin, cfg.x, cfg.z) : new KernelPlane(axisOrigin, null, axisDir)

    // Measure axial height in pln local Z
    const zCoords: number[] = []
    const explorer = new oc.TopExp_Explorer(rawFace.wrapped, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
    try {
      while (explorer.More()) {
        const vShape = r.cast(explorer.Current()) as any
        const pt = vShape.asTuple() as Vec3
        vShape.delete()
        zCoords.push(vDot(vSub(pt, pln.origin.toTuple()), pln.z_dir.toTuple()))
        explorer.Next()
      }
    } finally {
      explorer.delete()
    }
    const minZ = zCoords.length ? Math.min(...zCoords) : 0
    const maxZ = zCoords.length ? Math.max(...zCoords) : 0
    const height = maxZ - minZ
    const baseOrigin = vAdd(pln.origin.toTuple(), vScale(pln.z_dir.toTuple(), minZ))
    const basePln = new KernelPlane(baseOrigin, pln.x_dir, pln.z_dir)

    const round6 = (d: number) => Math.round(d * 1e6) / 1e6
    const [ox, oy, oz] = basePln.origin.toTuple().map(round6) as Vec3
    const plnStr = cfg ? fmtOffset(cfg.name, cfg.sign * cfg.offset(ox, oy, oz)) : `Location${formatLocG(basePln.location, 6)} * `
    const posStr = cfg ? fmtPos(...cfg.pos(ox, oy, oz)) : ''
    return `${plnStr}${posStr}Face.extrude(Circle(${formatG(radius, 6)}).edge(), (0, 0, ${formatG(height, 6)}))`
  }

  // SPHERE
  const adaptor: any = rawFace._geomAdaptor()
  let center: Vec3
  let radius: number
  try {
    const sph = adaptor.Sphere(), loc = sph.Location()
    try {
      center = [loc.X(), loc.Y(), loc.Z()]
      radius = sph.Radius()
    } finally {
      loc.delete(); sph.delete()
    }
  } finally {
    adaptor.delete()
  }
  return `Pos(${formatVecG(center, 6)}) * Sphere(${formatG(radius, 6)}).faces().filter_by(GeomType.SPHERE)[0]`
}

const SHAPE_KEYS: [string, string][] = [
  ['Rectangle', 'r'],
  ['Circle', 'c'],
  ['Sphere', 's'],
]

export function detectPrimitives(args: any[], kwargs: Record<string, any>, ctx: KernelContext): [KernelShape[], KernelShape[], string[]] {
  for (const key of Object.keys(kwargs)) {
    if (key !== 'mesh') throw new TypeError(`Unknown detect_primitives keyword ${key}`)
  }
  if (args.length > 1) throw new TypeError('detect_primitives accepts a single mesh argument')
  if (args.length === 1 && Object.hasOwn(kwargs, 'mesh')) throw new TypeError('Duplicate argument mesh')

  const input = args.length === 1 ? args[0] : kwargs.mesh
  const target = isKernelShape(input) ? input : isKernelShape(input?.shape) ? input.shape : null
  if (!target) throw new TypeError('detect_primitives requires a Shape')
  if (['Vertex', 'Edge', 'Wire'].includes(shapeKind(target.shape))) {
    return [kernelShapeList([]), kernelShapeList([]), []]
  }

  const meshIndex = MeshIndex.fromShape(target, ctx)
  if (!meshIndex.samples.length) return [kernelShapeList([]), kernelShapeList([]), []]

  const bounds = target.shape.boundingBox.bounds
  const shapeScale = vLen(vSub(bounds[1] as Vec3, bounds[0] as Vec3))
  if (shapeScale <= EPS) return [kernelShapeList([]), kernelShapeList(meshIndex.samples.map(s => s.face)), []]

  const cleanPlanePatches = detectPlanesFromCleanProxy(target, meshIndex, shapeScale, ctx)
  const claimed = new Set<number>()
  for (const p of cleanPlanePatches) for (const idx of p.faceIndices) claimed.add(idx)

  const spherePatches = detectSpheres(meshIndex, claimed, shapeScale)
  const afterSpheres = new Set(claimed)
  for (const p of spherePatches) for (const idx of p.faceIndices) afterSpheres.add(idx)

  const cylinderPatches = detectCylinders(meshIndex, afterSpheres, shapeScale)
  const afterCylinders = new Set(afterSpheres)
  for (const p of cylinderPatches) for (const idx of p.faceIndices) afterCylinders.add(idx)

  const normalPlanePatches = detectPlanesFromNormals(meshIndex, afterCylinders, shapeScale)

  const patches: DetectedPatch[] = [
    ...cleanPlanePatches,
    ...cylinderPatches,
    ...spherePatches,
    ...normalPlanePatches,
  ]

  const finalClaimed = new Set<number>()
  const rawPrimitives: KernelShape[] = []
  for (const patch of patches) {
    for (const idx of patch.faceIndices) finalClaimed.add(idx)
    if (patch.kind === 'plane') rawPrimitives.push(buildPlaneFace(patch, ctx))
    else if (patch.kind === 'cylinder') rawPrimitives.push(buildCylinderFace(patch, meshIndex, ctx))
    else rawPrimitives.push(buildSphereFace(patch, meshIndex, ctx))
  }

  const leftovers: KernelShape[] = []
  for (let i = 0; i < meshIndex.samples.length; i++) {
    if (!finalClaimed.has(i)) leftovers.push(meshIndex.samples[i]!.face)
  }

  const pairs = rawPrimitives.map(prim => ({ prim, code: primitiveToCode(prim, ctx) }))
  pairs.sort((a, b) => {
    const ka = planeSortKey(a.code), kb = planeSortKey(b.code)
    return ka[0] < kb[0] ? -1 : ka[0] > kb[0] ? 1 : ka[1] - kb[1]
  })

  const primitives = pairs.map(p => p.prim)
  const codeLines = pairs.map(p => p.code)
  if (codeLines.length) {
    const digits = Math.max(1, Math.ceil(Math.log10(codeLines.length)))
    for (let i = 0; i < codeLines.length; i++) {
      const prefix = SHAPE_KEYS.find(([label]) => codeLines[i]!.includes(label))?.[1] ?? 'p'
      codeLines[i] = `${prefix}${String(i).padStart(digits, '0')} = ${codeLines[i]!}`
    }
  }

  return [kernelShapeList(primitives), kernelShapeList(leftovers), codeLines]
}
