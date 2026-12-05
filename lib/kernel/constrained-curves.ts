import type { AnyShape, Edge, Plane, Wire } from 'replicad'
import { isKernelShape, shapeKind, shapeValue, type KernelContext, type KernelShape } from './types'
import { KernelAxis, KernelLocation, KernelPlane, KernelVector, kernelShapeList, replicadPlane, vectorTuple } from './values'

type P = [number, number, number]
type P2 = [number, number]

const RAD = Math.PI / 180
const TOL = 1e-6

const plus = (a: P, b: P): P => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const minus = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const times = (a: P, s: number): P => [a[0] * s, a[1] * s, a[2] * s]
const dot = (a: P, b: P) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const norm = (a: P) => Math.hypot(a[0], a[1], a[2])
const cross = (a: P, b: P): P => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
function unit(a: P): P {
  const n = norm(a)
  if (!n) throw new Error('A direction must be non-zero')
  return [a[0] / n, a[1] / n, a[2] / n]
}
function tuple(value: any): P {
  const p = Array.isArray(value)
    ? value
    : value?.toTuple?.() ?? value?.toArray?.() ?? [value?.X ?? value?.x, value?.Y ?? value?.y, value?.Z ?? value?.z ?? 0]
  if (p.length < 2 || p.some((x: any) => typeof x !== 'number' || !Number.isFinite(x))) {
    throw new TypeError('Expected a finite point or vector')
  }
  return [p[0], p[1], p[2] ?? 0]
}
function enumName(value: any): string {
  return String(value?.$enum ?? value?.name ?? value?.value ?? value?.__enum ?? value ?? '')
    .split('.')
    .at(-1)!
    .toUpperCase()
}
function positive(value: any, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be positive`)
  }
  return value
}

const sub2 = (a: P2, b: P2): P2 => [a[0] - b[0], a[1] - b[1]]
const add2 = (a: P2, b: P2): P2 => [a[0] + b[0], a[1] + b[1]]
const scale2 = (a: P2, s: number): P2 => [a[0] * s, a[1] * s]
const dot2 = (a: P2, b: P2) => a[0] * b[0] + a[1] * b[1]
const cross2 = (a: P2, b: P2) => a[0] * b[1] - a[1] * b[0]
const dist2 = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1])
const norm2 = (a: P2) => Math.hypot(a[0], a[1])
function unit2(a: P2): P2 {
  const n = norm2(a)
  return n > 1e-15 ? [a[0] / n, a[1] / n] : [1, 0]
}

function workplane(ctx: KernelContext): Plane {
  const p = ctx.current()?.plane
  if (p instanceof ctx.replicad.Plane) return p
  if (!p) return ctx.replicad.makePlane('XY')
  if (typeof p === 'string') return ctx.replicad.makePlane(p as any)
  return new ctx.replicad.Plane(
    tuple(p.origin ?? [0, 0, 0]),
    tuple(p.x_dir ?? p.xDir ?? [1, 0, 0]),
    tuple(p.z_dir ?? p.zDir ?? p.normal ?? [0, 0, 1]),
  )
}

function evalEdge3D(ctx: KernelContext, edge: Edge, u: number): { p: P; d1: P } {
  const c: any = edge.curve.wrapped
  const first = c.FirstParameter()
  const last = c.LastParameter()
  const param = first + u * (last - first)
  const pnt = new ctx.oc.gp_Pnt()
  const vec = new ctx.oc.gp_Vec()
  try {
    c.D1(param, pnt, vec)
    const sign = edge.wrapped.Orientation() === ctx.oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1
    const actualParam = sign < 0 ? last - u * (last - first) : param
    if (sign < 0) c.D1(actualParam, pnt, vec)
    return {
      p: [pnt.X(), pnt.Y(), pnt.Z()],
      d1: [vec.X() * sign, vec.Y() * sign, vec.Z() * sign],
    }
  } finally {
    pnt.delete()
    vec.delete()
  }
}

/** Construct cylindrical or conical helices backed by OpenCascade surfaces. */
export function makeHelixWire(
  ctx: KernelContext,
  pitchVal: number,
  heightVal: number,
  radiusVal: number,
  centerVal: any = [0, 0, 0],
  directionVal: any = [0, 0, 1],
  coneAngleVal = 0,
  lefthand = false,
): Wire {
  const pitch = positive(pitchVal, 'pitch')
  const height = positive(heightVal, 'height')
  const radius = positive(radiusVal, 'radius')
  const center = tuple(centerVal)
  const dir = unit(tuple(directionVal))
  const coneAngle = Number(coneAngleVal ?? 0)
  if (!Number.isFinite(coneAngle) || Math.abs(coneAngle) >= 90) {
    throw new RangeError('cone_angle must have magnitude less than 90 degrees')
  }
  if (Math.abs(coneAngle) < 1e-12) {
    return ctx.replicad.makeHelix(pitch, height, radius, center, dir, Boolean(lefthand))
  }
  const semiAngle = coneAngle * RAD
  const endRadius = radius + height * Math.tan(semiAngle)
  if (endRadius < -1e-9) {
    throw new RangeError('Conical helix tapers past zero radius before reaching full height')
  }

  const { oc, replicad: r } = ctx
  const temps: any[] = []
  try {
    const pnt = r.asPnt(center)
    const axisDir = r.asDir(dir)
    const ax3 = new oc.gp_Ax3(pnt, axisDir)
    const surf = new oc.Geom_ConicalSurface(ax3, semiAngle, radius)
    temps.push(pnt, axisDir, ax3, surf)

    const sign = lefthand ? -1 : 1
    const dx = sign * 2 * Math.PI
    const dy = pitch
    const hyp = Math.hypot(dx, dy)
    const lineDirX = dx / hyp
    const lineDirY = dy / hyp
    const lineLen = height / lineDirY / Math.cos(semiAngle)

    const origin2d = new oc.gp_Pnt2d(0, 0)
    const dir2d = new oc.gp_Dir2d(lineDirX, lineDirY)
    const geomLine = new oc.Geom2d_Line(origin2d, dir2d)
    const uStart = geomLine.Value(0)
    const uStop = geomLine.Value(lineLen)
    const seg = new oc.GC_MakeSegment2d(uStart, uStop)
    const trimmed = seg.Value()
    const edgeBuilder = new oc.BRepBuilderAPI_MakeEdge(trimmed, surf)
    const edge = edgeBuilder.Edge()
    const wireBuilder = new oc.BRepBuilderAPI_MakeWire(edge)
    const wire = wireBuilder.Wire()
    temps.push(origin2d, dir2d, geomLine, uStart, uStop, seg, trimmed, edgeBuilder, edge, wireBuilder)

    oc.BRepLib.BuildCurves3d(wire, 1e-9, oc.GeomAbs_Shape.GeomAbs_C1, 14, 2000)
    return new r.Wire(wire)
  } finally {
    for (let i = temps.length - 1; i >= 0; i--) temps[i]?.delete?.()
  }
}

function fitCommonPlaneNormal(points: P[], basePoint: P, rayDir: P): P {
  let planeNormal: P | null = null
  for (const pt of points) {
    const rel = minus(pt, basePoint)
    const c = cross(rayDir, rel)
    const n = norm(c)
    if (n > 1e-6) {
      planeNormal = [c[0] / n, c[1] / n, c[2] / n]
      break
    }
  }
  if (!planeNormal) {
    const fallback: P = Math.abs(rayDir[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]
    return unit(cross(rayDir, fallback))
  }
  for (const pt of points) {
    if (Math.abs(dot(minus(pt, basePoint), planeNormal)) > 1e-5) {
      throw new Error('IntersectingLine targets must lie in the same plane as its start and direction')
    }
  }
  return planeNormal
}

function bisect1D(fn: (u: number) => number, a0: number, b0: number, iters = 48): number {
  let a = a0
  let b = b0
  let fa = fn(a)
  const fb = fn(b)
  if (Math.abs(fa) <= 1e-13) return a
  if (Math.abs(fb) <= 1e-13) return b
  for (let i = 0; i < iters; i++) {
    const m = 0.5 * (a + b)
    const fm = fn(m)
    if (Math.abs(fm) <= 1e-13) return m
    if ((fa < 0 && fm > 0) || (fa > 0 && fm < 0)) {
      b = m
    } else {
      a = m
      fa = fm
    }
  }
  return 0.5 * (a + b)
}

function goldenMin1D(fn: (u: number) => number, a0: number, b0: number, iters = 42): number {
  const gr = (Math.sqrt(5) - 1) / 2
  let a = a0
  let b = b0
  let c = b - gr * (b - a)
  let d = a + gr * (b - a)
  let fc = fn(c)
  let fd = fn(d)
  for (let i = 0; i < iters; i++) {
    if (fc < fd) {
      b = d
      d = c
      fd = fc
      c = b - gr * (b - a)
      fc = fn(c)
    } else {
      a = c
      c = d
      fc = fd
      d = a + gr * (b - a)
      fd = fn(d)
    }
  }
  return 0.5 * (a + b)
}

function extractShapeVertices(ctx: KernelContext, rawShape: any): P[] {
  const { oc } = ctx
  const pts: P[] = []
  if (!rawShape || rawShape.IsNull?.()) return pts
  const exp = new oc.TopExp_Explorer(rawShape, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  try {
    while (exp.More()) {
      const v = oc.TopoDS.Vertex(exp.Current())
      const p = oc.BRep_Tool.Pnt(v)
      pts.push([p.X(), p.Y(), p.Z()])
      p.delete()
      exp.Next()
    }
  } finally {
    exp.delete()
  }
  return pts
}

function intersectInfiniteRayWithCurvedEdges(
  ctx: KernelContext,
  start: P,
  u: P,
  targets: Edge[],
): { distances: number[]; zeroHit: boolean } {
  const sampled: P[] = []
  for (const e of targets) {
    for (let k = 0; k <= 24; k++) sampled.push(tuple(e.pointAt(k / 24)))
  }
  const planeNormal = fitCommonPlaneNormal(sampled, start, u)
  const perp = unit(cross(planeNormal, u))

  const distances: number[] = []
  let zeroHit = false
  const record = (t: number) => {
    const d = Math.abs(t)
    if (d < 1e-9) zeroHit = true
    else distances.push(d)
  }

  for (const target of targets) {
    if (target.geomType === 'LINE') {
      const a = tuple(target.startPoint)
      const b = tuple(target.endPoint)
      const v = minus(b, a)
      const w = minus(a, start)
      const n = cross(u, v)
      const denominator = dot(n, n)
      if (denominator < 1e-20 * dot(v, v)) continue
      const t = dot(cross(w, v), n) / denominator
      const s = dot(cross(w, u), n) / denominator
      if (s >= -1e-6 / norm(v) && s <= 1 + 1e-6 / norm(v)) record(t)
      continue
    }

    const N = 128
    const fn = (s: number) => dot(minus(tuple(target.pointAt(s)), start), perp)
    const vals: number[] = []
    for (let i = 0; i <= N; i++) vals.push(fn(i / N))

    for (let i = 0; i < N; i++) {
      const f0 = vals[i]!
      const f1 = vals[i + 1]!
      if (Math.abs(f0) <= 1e-7) {
        const pt = tuple(target.pointAt(i / N))
        record(dot(minus(pt, start), u))
      }
      if ((f0 < 0 && f1 > 0) || (f0 > 0 && f1 < 0) || Math.abs(f1) <= 1e-7) {
        const sStar = bisect1D(fn, i / N, (i + 1) / N)
        const pt = tuple(target.pointAt(sStar))
        if (Math.abs(dot(minus(pt, start), perp)) <= 1e-5) {
          record(dot(minus(pt, start), u))
        }
      }
    }
    for (let i = 1; i < N; i++) {
      const a0 = Math.abs(vals[i - 1]!)
      const a1 = Math.abs(vals[i]!)
      const a2 = Math.abs(vals[i + 1]!)
      if (a1 <= a0 && a1 <= a2 && a1 < 0.25) {
        const sStar = goldenMin1D(s => Math.abs(fn(s)), (i - 1) / N, (i + 1) / N)
        const pt = tuple(target.pointAt(sStar))
        if (Math.abs(dot(minus(pt, start), perp)) <= 1e-5) {
          record(dot(minus(pt, start), u))
        }
      }
    }
  }
  return { distances, zeroHit }
}

/** IntersectingLine supporting straight, curved, and surface/solid targets. */
export function solveIntersectingLine(ctx: KernelContext, start: P, u: P, other: any): Edge {
  const r = ctx.replicad
  if (!isKernelShape(other)) {
    throw new TypeError('IntersectingLine requires an edge, wire, curve, or surface target')
  }
  const hasSurface = other.shape.faces.length > 0 || other.shape.solids.length > 0
  const targets = other.shape instanceof r.Edge ? [other.shape] : other.shape.edges

  // Preserve exact analytical fast-path for straight-edge targets
  if (!hasSurface && targets.length > 0 && targets.every(e => e.geomType === 'LINE')) {
    const distances: number[] = []
    for (const target of targets) {
      const a = tuple(target.startPoint)
      const b = tuple(target.endPoint)
      const v = minus(b, a)
      const w = minus(a, start)
      const n = cross(u, v)
      const denominator = dot(n, n)
      if (denominator < 1e-20 * dot(v, v)) continue
      const t = dot(cross(w, v), n) / denominator
      const s = dot(cross(w, u), n) / denominator
      const axisPoint = plus(start, times(u, t))
      const targetPoint = plus(a, times(v, s))
      if (norm(minus(axisPoint, targetPoint)) > 1e-6) {
        throw new Error('IntersectingLine targets must lie in the same plane as its start and direction')
      }
      if (s >= -1e-6 / norm(v) && s <= 1 + 1e-6 / norm(v)) distances.push(Math.abs(t))
    }
    if (!distances.length) throw new Error('No intersections found')
    const length = Math.min(...distances)
    if (length < 1e-9) throw new Error('Intersection coincides with the start; cannot create a zero-length line')
    return r.makeLine(start, plus(start, times(u, length)))
  }

  if (!hasSurface) {
    if (!targets.length) throw new Error('No intersections found')
    const { distances, zeroHit } = intersectInfiniteRayWithCurvedEdges(ctx, start, u, targets)
    if (!distances.length) {
      if (zeroHit) throw new Error('Intersection coincides with the start; cannot create a zero-length line')
      throw new Error('No intersections found')
    }
    const length = Math.min(...distances)
    return r.makeLine(start, plus(start, times(u, length)))
  }

  // Surface / Shell / Solid targets
  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = other.shape.boundingBox.bounds
  const span =
    2 *
      Math.hypot(
        Math.max(maxX, start[0]) - Math.min(minX, start[0]),
        Math.max(maxY, start[1]) - Math.min(minY, start[1]),
        Math.max(maxZ, start[2]) - Math.min(minZ, start[2]),
      ) +
    20
  const rayA = minus(start, times(u, span))
  const rayB = plus(start, times(u, span))
  const ray = r.makeLine(rayA, rayB)
  const distances: number[] = []
  let zeroHit = false

  const section = new ctx.oc.BRepAlgoAPI_Section(other.shape.wrapped, ray.wrapped, true)
  const common = new ctx.oc.BRepAlgoAPI_Common(ray.wrapped, other.shape.wrapped)
  try {
    section.Build()
    common.Build()
    const pts: P[] = []
    if (section.IsDone()) pts.push(...extractShapeVertices(ctx, section.Shape()))
    if (common.IsDone()) pts.push(...extractShapeVertices(ctx, common.Shape()))
    for (const pt of pts) {
      if (norm(minus(pt, rayA)) < 1e-4 || norm(minus(pt, rayB)) < 1e-4) continue
      const rel = minus(pt, start)
      if (norm(cross(rel, u)) > 1e-4) continue
      const d = Math.abs(dot(rel, u))
      if (d < 1e-9) zeroHit = true
      else distances.push(d)
    }
  } finally {
    section.delete()
    common.delete()
    ray.delete()
  }

  if (!distances.length) {
    if (zeroHit) throw new Error('Intersection coincides with the start; cannot create a zero-length line')
    throw new Error('No intersections found')
  }
  const length = Math.min(...distances)
  return r.makeLine(start, plus(start, times(u, length)))
}

function edgeTrimStartToU(ctx: KernelContext, edge: Edge, uEnd: number): Edge | null {
  if (uEnd <= 1e-7) return null
  if (uEnd >= 1 - 1e-7) return edge.clone()
  const { oc, replicad: r } = ctx
  const reversed = edge.wrapped.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED
  const c = oc.BRep_Tool.Curve(edge.wrapped)
  const first = c.First
  const last = c.Last
  try {
    if (!reversed) {
      const pEnd = first + uEnd * (last - first)
      const mk = new oc.BRepBuilderAPI_MakeEdge(c.returnValue, first, pEnd)
      try {
        if (!mk.IsDone()) return null
        return new r.Edge(mk.Edge())
      } finally {
        mk.delete()
      }
    } else {
      const pStart = last - uEnd * (last - first)
      const mk = new oc.BRepBuilderAPI_MakeEdge(c.returnValue, pStart, last)
      try {
        if (!mk.IsDone()) return null
        return r.cast(mk.Edge().Reversed()) as Edge
      } finally {
        mk.delete()
      }
    }
  } finally {
    c.returnValue.delete()
  }
}

function findEdgeParameterOfPoint(edge: Edge, targetPt: P): number | null {
  const N = 128
  let bestI = 0
  let bestD = Infinity
  for (let i = 0; i <= N; i++) {
    const d = norm(minus(tuple(edge.pointAt(i / N)), targetPt))
    if (d < bestD) {
      bestD = d
      bestI = i
    }
  }
  const lo = Math.max(0, (bestI - 1) / N)
  const hi = Math.min(1, (bestI + 1) / N)
  const uStar = goldenMin1D(u => norm(minus(tuple(edge.pointAt(u)), targetPt)), lo, hi)
  const finalD = norm(minus(tuple(edge.pointAt(uStar)), targetPt))
  return finalD <= 1e-4 ? uStar : null
}

/** Trim an Edge from u=0 to its earliest positive intersection with a geometric limit. */
export function trimEdgeToLimit(ctx: KernelContext, sourceEdge: Edge, limit: any): Edge | null {
  const r = ctx.replicad
  const candidatesU: number[] = []
  const [[bMinX, bMinY, bMinZ], [bMaxX, bMaxY, bMaxZ]] = sourceEdge.boundingBox.bounds
  const sceneSpan = Math.hypot(bMaxX - bMinX, bMaxY - bMinY, bMaxZ - bMinZ) + 100

  let targetShape: AnyShape | null = null
  let ownedTarget = false

  if (isKernelShape(limit)) {
    targetShape = limit.shape
  } else if (limit instanceof KernelAxis || limit?.__cadValue === 'Axis') {
    const pos = tuple(limit.position)
    const dir = unit(tuple(limit.direction))
    const span = sceneSpan + norm(minus(pos, [bMinX, bMinY, bMinZ])) * 2
    targetShape = r.makeLine(minus(pos, times(dir, span)), plus(pos, times(dir, span)))
    ownedTarget = true
  } else if (limit instanceof KernelPlane || limit?.__cadValue === 'Plane') {
    const pl = replicadPlane(limit, ctx)
    const span = (sceneSpan + norm(minus(tuple(pl.origin), [bMinX, bMinY, bMinZ]))) * 4
    targetShape = (r.drawRectangle(span, span).sketchOnPlane(pl) as any).face()
    ownedTarget = true
  } else if (limit instanceof KernelLocation || limit?.__cadValue === 'Location') {
    const pt = vectorTuple(limit.position)
    const u = findEdgeParameterOfPoint(sourceEdge, pt)
    if (u != null && u > 1e-6) candidatesU.push(u)
  } else {
    const pt = tuple(limit)
    const wp = workplane(ctx)
    const worldPt = tuple(wp.toWorldCoords(pt))
    for (const candidate of [pt, worldPt]) {
      const u = findEdgeParameterOfPoint(sourceEdge, candidate)
      if (u != null && u > 1e-6) candidatesU.push(u)
    }
  }

  if (targetShape) {
    try {
      const section = new ctx.oc.BRepAlgoAPI_Section(sourceEdge.wrapped, targetShape.wrapped, true)
      const common = new ctx.oc.BRepAlgoAPI_Common(sourceEdge.wrapped, targetShape.wrapped)
      try {
        section.Build()
        common.Build()
        const pts: P[] = []
        if (section.IsDone()) pts.push(...extractShapeVertices(ctx, section.Shape()))
        if (common.IsDone()) pts.push(...extractShapeVertices(ctx, common.Shape()))
        const targetEdges = targetShape instanceof r.Edge ? [targetShape] : targetShape.edges
        for (const te of targetEdges) {
          const dist = new ctx.oc.BRepExtrema_DistShapeShape(sourceEdge.wrapped, te.wrapped)
          try {
            if (dist.IsDone() && dist.Value() <= 1e-5) {
              for (let k = 1; k <= dist.NbSolution(); k++) {
                const p = dist.PointOnShape1(k)
                pts.push([p.X(), p.Y(), p.Z()])
                p.delete()
              }
            }
          } finally {
            dist.delete()
          }
        }
        for (const pt of pts) {
          const u = findEdgeParameterOfPoint(sourceEdge, pt)
          if (u != null && u > 1e-6) candidatesU.push(u)
        }
      } finally {
        section.delete()
        common.delete()
      }
    } finally {
      if (ownedTarget) targetShape.delete()
    }
  }

  if (!candidatesU.length) return null
  const uMin = Math.min(...candidatesU)
  return edgeTrimStartToU(ctx, sourceEdge, uMin)
}

/** Solve DoubleTangentArc for straight, polyline/wire, and general curved planar targets. */
export function solveDoubleTangentArc(
  ctx: KernelContext,
  pntVal: any,
  tangentVal: any,
  otherVal: any,
  keepVal: any = 'TOP',
): Edge {
  const r = ctx.replicad
  const keep = enumName(keepVal ?? 'TOP')
  if (keep !== 'TOP' && keep !== 'BOTTOM') {
    throw new Error('DoubleTangentArc keep must be TOP or BOTTOM')
  }
  const wp = workplane(ctx)
  const start = localPoint(wp, tuple(pntVal))
  const localTan = unit(tuple(tangentVal))
  const tangent = unit(
    plus(
      plus(times(tuple(wp.xDir), localTan[0]), times(tuple(wp.yDir), localTan[1])),
      times(tuple(wp.zDir), localTan[2]),
    ),
  )
  if (!isKernelShape(otherVal)) throw new TypeError('Expected an edge, wire, or curve target')
  const edges = otherVal.shape instanceof r.Edge ? [otherVal.shape] : otherVal.shape.edges
  if (!edges.length) throw new TypeError('Expected an edge or wire')

  // Fast exact path for single XY straight line
  if (
    edges.length === 1 &&
    edges[0]!.geomType === 'LINE' &&
    Math.abs(start[2]) < 1e-9 &&
    Math.abs(tangent[2]) < 1e-9 &&
    Math.abs(tuple(edges[0]!.startPoint)[2]) < 1e-9 &&
    Math.abs(tuple(edges[0]!.endPoint)[2]) < 1e-9
  ) {
    const target = edges[0]!
    const a = tuple(target.startPoint)
    const b = tuple(target.endPoint)
    const d = unit(minus(b, a))
    const normal: P = [-d[1], d[0], 0]
    const perp: P = [-tangent[1], tangent[0], 0]
    const solutions: { radius: number; end: P }[] = []
    for (const side of [-1, 1]) {
      for (const sign of [-1, 1]) {
        const v = times(perp, side)
        const denominator = dot(normal, v) - sign
        if (Math.abs(denominator) < 1e-12) continue
        const radius = -dot(normal, minus(start, a)) / denominator
        if (radius <= 1e-8) continue
        const center = plus(start, times(v, radius))
        const end = minus(center, times(normal, dot(normal, minus(center, a))))
        if (dot(minus(end, a), d) < -1e-6 || dot(minus(end, b), d) > 1e-6) continue
        if (!solutions.some(s => norm(minus(s.end, end)) < 1e-6)) solutions.push({ radius, end })
      }
    }
    if (!solutions.length) throw new Error('No double tangent arc exists')
    const chosen = keep === 'BOTTOM' ? solutions.at(-1)! : solutions[0]!
    return r.makeTangentArc(start, tangent, chosen.end)
  }

  // Verify all target edges lie in a common plane with (start, tangent)
  const allSampled: P[] = []
  const edgePolylines: { edge: Edge; pts: P[]; tans: P[] }[] = []
  const S = 160
  for (const e of edges) {
    const pts: P[] = []
    const tans: P[] = []
    for (let i = 0; i <= S; i++) {
      const ev = evalEdge3D(ctx, e, i / S)
      pts.push(ev.p)
      tans.push(unit(ev.d1))
      if (i % 8 === 0) allSampled.push(ev.p)
    }
    edgePolylines.push({ edge: e, pts, tans })
  }

  let planeNormal: P | null = null
  for (const pt of allSampled) {
    const rel = minus(pt, start)
    const c = cross(tangent, rel)
    if (norm(c) > 1e-6) {
      planeNormal = unit(c)
      break
    }
  }
  if (!planeNormal) {
    for (let i = 0; i < allSampled.length && !planeNormal; i++) {
      for (let j = i + 1; j < allSampled.length; j++) {
        const c = cross(minus(allSampled[i]!, start), minus(allSampled[j]!, start))
        if (norm(c) > 1e-6) {
          planeNormal = unit(c)
          break
        }
      }
    }
  }
  if (!planeNormal) throw new Error('No double tangent arc exists')
  // Orient normal consistently with +Z (or active workplane zDir) so TOP/BOTTOM match straight-line behavior
  if (dot(planeNormal, tuple(wp.zDir)) < 0) planeNormal = times(planeNormal, -1)
  if (Math.abs(dot(tangent, planeNormal)) > 1e-5) {
    throw new Error('DoubleTangentArc only works on a single plane')
  }
  for (const pt of allSampled) {
    if (Math.abs(dot(minus(pt, start), planeNormal)) > 1e-5) {
      throw new Error('DoubleTangentArc only works on a single plane')
    }
  }

  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = otherVal.shape.boundingBox.bounds
  const maxSize =
    10 *
      Math.hypot(
        Math.max(maxX, start[0]) - Math.min(minX, start[0]),
        Math.max(maxY, start[1]) - Math.min(minY, start[1]),
        Math.max(maxZ, start[2]) - Math.min(minZ, start[2]),
      ) +
    1

  const perp = unit(cross(planeNormal, tangent))

  const fastMinDistToAll = (center: P): number => {
    let best = Infinity
    for (const poly of edgePolylines) {
      const pts = poly.pts
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!
        const b = pts[i + 1]!
        const ab = minus(b, a)
        const len2 = dot(ab, ab)
        const t = len2 > 1e-20 ? Math.max(0, Math.min(1, dot(minus(center, a), ab) / len2)) : 0
        const d = norm(minus(center, plus(a, times(ab, t))))
        if (d < best) best = d
      }
    }
    return best
  }

  const sideSolutions: { radius: number; end: P }[] = []
  for (const side of [-1, 1]) {
    const v = times(perp, side)
    const candidates: { radius: number; end: P }[] = []

    for (const poly of edgePolylines) {
      const e = poly.edge
      if (e.geomType === 'LINE') {
        const a = tuple(e.startPoint)
        const b = tuple(e.endPoint)
        const d = unit(minus(b, a))
        const normal = unit(cross(planeNormal, d))
        for (const sign of [-1, 1]) {
          const denom = dot(normal, v) - sign
          if (Math.abs(denom) < 1e-12) continue
          const radius = -dot(normal, minus(start, a)) / denom
          if (radius <= 1e-8 || radius > maxSize) continue
          const center = plus(start, times(v, radius))
          const end = minus(center, times(normal, dot(normal, minus(center, a))))
          if (dot(minus(end, a), d) < -1e-6 || dot(minus(end, b), d) > 1e-6) continue
          candidates.push({ radius, end })
        }
        continue
      }

      const evalG = (u: number): { g: number; r: number; q: P; t: P } | null => {
        const ev = evalEdge3D(ctx, e, u)
        const diff = minus(ev.p, start)
        const denom = dot(diff, v)
        if (denom <= 1e-9) return null
        const rCand = dot(diff, diff) / (2 * denom)
        if (rCand <= 1e-8 || rCand > maxSize) return null
        const center = plus(start, times(v, rCand))
        const tanU = unit(ev.d1)
        return { g: dot(minus(ev.p, center), tanU), r: rCand, q: ev.p, t: tanU }
      }

      const samples: ({ g: number; r: number; q: P } | null)[] = []
      for (let i = 0; i <= S; i++) {
        const q = poly.pts[i]!
        const diff = minus(q, start)
        const denom = dot(diff, v)
        if (denom <= 1e-9) {
          samples.push(null)
          continue
        }
        const rCand = dot(diff, diff) / (2 * denom)
        if (rCand <= 1e-8 || rCand > maxSize) {
          samples.push(null)
          continue
        }
        const center = plus(start, times(v, rCand))
        samples.push({ g: dot(minus(q, center), poly.tans[i]!), r: rCand, q })
      }

      const checkAndPush = (uStar: number) => {
        const res = evalG(uStar)
        if (!res) return
        const center = plus(start, times(v, res.r))
        const radial = minus(res.q, center)
        const rDist = norm(radial)
        if (Math.abs(rDist - res.r) > 1e-5) return
        const circTan = unit(cross(planeNormal!, radial))
        if (norm(cross(circTan, res.t)) > 1e-3) return
        if (norm(minus(res.q, start)) <= 1e-6) return
        candidates.push({ radius: res.r, end: res.q })
      }

      for (let i = 0; i < S; i++) {
        const s0 = samples[i]
        const s1 = samples[i + 1]
        if (!s0 || !s1) continue
        if (Math.abs(s0.g) <= 1e-7) checkAndPush(i / S)
        if ((s0.g < 0 && s1.g > 0) || (s0.g > 0 && s1.g < 0) || Math.abs(s1.g) <= 1e-7) {
          const uStar = bisect1D(u => evalG(u)?.g ?? 0, i / S, (i + 1) / S)
          checkAndPush(uStar)
        }
      }
      for (let i = 1; i < S; i++) {
        const s0 = samples[i - 1]
        const s1 = samples[i]
        const s2 = samples[i + 1]
        if (!s0 || !s1 || !s2) continue
        if (Math.abs(s1.g) <= Math.abs(s0.g) && Math.abs(s1.g) <= Math.abs(s2.g) && Math.abs(s1.g) < 0.1) {
          const uStar = goldenMin1D(u => Math.abs(evalG(u)?.g ?? 1e9), (i - 1) / S, (i + 1) / S)
          checkAndPush(uStar)
        }
      }
    }

    // Filter out circles that cross closer to another edge of a multi-edge wire, and pick smallest radius per side
    const nonPenetrating = candidates
      .filter(c => fastMinDistToAll(plus(start, times(v, c.radius))) >= c.radius - 1e-3)
      .sort((a, b) => a.radius - b.radius)
    const best = nonPenetrating[0] ?? candidates.sort((a, b) => a.radius - b.radius)[0]
    if (best && !sideSolutions.some(s => norm(minus(s.end, best.end)) < 1e-5)) {
      sideSolutions.push(best)
    }
  }

  if (!sideSolutions.length) throw new Error('No double tangent arc exists')
  const chosen = keep === 'BOTTOM' ? sideSolutions.at(-1)! : sideSolutions[0]!
  return r.makeTangentArc(start, tangent, chosen.end)
}

function localPoint(wp: Plane, p: P): P {
  return tuple(wp.toWorldCoords(p))
}

// ============================================================================
// General 2D Constrained Curve Engine (ConstrainedLines & ConstrainedArcs)
// ============================================================================

type Qualifier = 'UNQUALIFIED' | 'ENCLOSING' | 'ENCLOSED' | 'OUTSIDE'

interface Curve2D {
  kind: 'curve'
  edge: Edge
  qualifier: Qualifier
  isInfiniteAxis?: boolean
  geomType: string
  circle?: { center: P2; radius: number; ccw: boolean; isClosed: boolean }
  line?: { a: P2; b: P2; dir: P2; nLeft: P2; length: number }
  samples: { u: number; p: P2; t: P2; nLeft: P2 }[]
  eval: (u: number) => { p: P2; d1: P2; t: P2; nLeft: P2 }
}

interface Point2DTarget {
  kind: 'point'
  p: P2
}

type TangencyTarget = Curve2D | Point2DTarget

function parseQualifier(q: any): Qualifier {
  const n = enumName(q)
  if (n === 'ENCLOSING' || n === 'ENCLOSED' || n === 'OUTSIDE' || n === 'UNQUALIFIED') return n
  throw new TypeError(`Invalid tangency qualifier: ${String(q)}`)
}

function axisToLongEdge(ctx: KernelContext, axis: KernelAxis, span = 2000): Edge {
  const pos = vectorTuple(axis.position)
  const dir = vectorTuple(axis.direction)
  const d2 = Math.hypot(dir[0], dir[1])
  if (d2 < 1e-7) throw new Error("Axis can't be perpendicular to Plane.XY")
  const ux = dir[0] / d2
  const uy = dir[1] / d2
  return ctx.replicad.makeLine([pos[0] - ux * span, pos[1] - uy * span, 0], [pos[0] + ux * span, pos[1] + uy * span, 0])
}

function buildCurve2D(ctx: KernelContext, edge: Edge, qualifier: Qualifier, isInfiniteAxis = false): Curve2D {
  const geomType = edge.geomType
  let circle: Curve2D['circle']
  let line: Curve2D['line']

  if (geomType === 'CIRCLE') {
    const ad = new ctx.oc.BRepAdaptor_Curve(edge.wrapped)
    const circ = ad.Circle()
    const loc = circ.Location()
    const axDir = circ.Axis().Direction()
    const reversed = edge.wrapped.Orientation() === ctx.oc.TopAbs_Orientation.TopAbs_REVERSED
    const ccw = (axDir.Z() >= 0) !== reversed
    circle = {
      center: [loc.X(), loc.Y()],
      radius: circ.Radius(),
      ccw,
      isClosed: norm(minus(tuple(edge.startPoint), tuple(edge.endPoint))) < 1e-6,
    }
    axDir.delete()
    loc.delete()
    circ.delete()
    ad.delete()
  } else if (geomType === 'LINE') {
    const a3 = tuple(edge.startPoint)
    const b3 = tuple(edge.endPoint)
    const a: P2 = [a3[0], a3[1]]
    const b: P2 = [b3[0], b3[1]]
    const length = dist2(a, b)
    const dir = unit2(sub2(b, a))
    line = { a, b, dir, nLeft: [-dir[1], dir[0]], length }
  }

  const evalFn = (u: number) => {
    const clamped = Math.max(0, Math.min(1, u))
    const ev = evalEdge3D(ctx, edge, clamped)
    const p: P2 = [ev.p[0], ev.p[1]]
    const d1: P2 = [ev.d1[0], ev.d1[1]]
    const t = unit2(d1)
    return { p, d1, t, nLeft: [-t[1], t[0]] as P2 }
  }

  const N = geomType === 'LINE' ? 8 : 96
  const samples: Curve2D['samples'] = []
  for (let i = 0; i <= N; i++) {
    const u = i / N
    const ev = evalFn(u)
    samples.push({ u, p: ev.p, t: ev.t, nLeft: ev.nLeft })
  }

  return { kind: 'curve', edge, qualifier, isInfiniteAxis, geomType, circle, line, samples, eval: evalFn }
}

function pointOnCurveParam(c: Curve2D, p: P2, tol = 1e-4): number | null {
  if (c.line) {
    const rel = sub2(p, c.line.a)
    if (Math.abs(dot2(rel, c.line.nLeft)) > tol) return null
    const s = dot2(rel, c.line.dir)
    if (!c.isInfiniteAxis && (s < -tol || s > c.line.length + tol)) return null
    return Math.max(0, Math.min(1, s / c.line.length))
  }
  let bestI = 0
  let bestD = Infinity
  for (let i = 0; i < c.samples.length; i++) {
    const d = dist2(c.samples[i]!.p, p)
    if (d < bestD) {
      bestD = d
      bestI = i
    }
  }
  const step = 1 / (c.samples.length - 1)
  const lo = Math.max(0, c.samples[bestI]!.u - step)
  const hi = Math.min(1, c.samples[bestI]!.u + step)
  const uStar = goldenMin1D(u => dist2(c.eval(u).p, p), lo, hi, 36)
  if (c.circle?.isClosed) {
    const d0 = dist2(c.eval(0).p, p)
    if (d0 < dist2(c.eval(uStar).p, p)) return d0 <= tol ? 0 : null
  }
  return dist2(c.eval(uStar).p, p) <= tol ? uStar : null
}

function checkLineQualifier(c: Curve2D, u: number, lineDir: P2): boolean {
  if (c.qualifier === 'UNQUALIFIED') return true
  if (c.qualifier === 'ENCLOSED') return false
  const t = c.eval(u).t
  const align = dot2(lineDir, t)
  return c.qualifier === 'ENCLOSING' ? align > 1e-7 : align < -1e-7
}

function allowedCircleSigns(c: Curve2D, solRadius?: number): number[] {
  if (c.qualifier === 'UNQUALIFIED') return [1, -1]
  if (c.qualifier === 'OUTSIDE') {
    if (c.circle && !c.circle.ccw) return [1]
    return [-1]
  }
  // ENCLOSING or ENCLOSED -> interior side (+nLeft for CCW circle)
  const interiorSign = c.circle && !c.circle.ccw ? -1 : 1
  if (c.circle && solRadius != null) {
    if (c.qualifier === 'ENCLOSING' && solRadius < c.circle.radius - 1e-6) return []
    if (c.qualifier === 'ENCLOSED' && solRadius > c.circle.radius + 1e-6) return []
  }
  return [interiorSign]
}

function checkCircleSolutionQualifier(c: Curve2D, u: number, center: P2, radius: number): boolean {
  if (c.qualifier === 'UNQUALIFIED') return true
  const ev = c.eval(u)
  const toCenter = sub2(center, ev.p)
  const side = dot2(toCenter, ev.nLeft) * (c.circle && !c.circle.ccw ? -1 : 1)
  if (c.qualifier === 'OUTSIDE') {
    if (c.circle) return Math.abs(dist2(center, c.circle.center) - (c.circle.radius + radius)) <= 1e-4
    return side < -1e-7
  }
  if (c.qualifier === 'ENCLOSING') {
    if (c.circle) {
      return radius >= c.circle.radius - 1e-5 && Math.abs(dist2(center, c.circle.center) - (radius - c.circle.radius)) <= 1e-4
    }
    return side > 1e-7
  }
  if (c.qualifier === 'ENCLOSED') {
    if (c.circle) {
      return radius <= c.circle.radius + 1e-5 && Math.abs(dist2(center, c.circle.center) - (c.circle.radius - radius)) <= 1e-4
    }
    return side > 1e-7
  }
  return true
}

function parsePoint2D(value: any): P2 {
  if (isKernelShape(value)) {
    if (shapeKind(value.shape) === 'Vertex') {
      const p = tuple((value.shape as any).point ?? value.shape.boundingBox.center)
      return [p[0], p[1]]
    }
    throw new TypeError(`Invalid tangency: ${value.kind}`)
  }
  if (value instanceof KernelAxis || value?.__cadValue === 'Axis') {
    throw new TypeError('Unexpected Axis in point parser')
  }
  const p = tuple(value)
  return [p[0], p[1]]
}

function parseLineTangencyArg(ctx: KernelContext, arg: any, allowAxisAsRef: boolean): Curve2D | Point2DTarget | KernelAxis {
  if (arg instanceof KernelAxis || arg?.__cadValue === 'Axis') {
    if (allowAxisAsRef) return arg
    return buildCurve2D(ctx, axisToLongEdge(ctx, arg), 'UNQUALIFIED', true)
  }
  if (Array.isArray(arg) && arg.length === 2 && (isKernelShape(arg[0]) || arg[0] instanceof KernelAxis || arg[0]?.__cadValue === 'Axis')) {
    const qual = parseQualifier(arg[1])
    if (arg[0] instanceof KernelAxis || arg[0]?.__cadValue === 'Axis') {
      return buildCurve2D(ctx, axisToLongEdge(ctx, arg[0]), qual, true)
    }
    if (!(arg[0].shape instanceof ctx.replicad.Edge)) {
      throw new TypeError(`Invalid tangency: expected Edge in tuple`)
    }
    return buildCurve2D(ctx, arg[0].shape, qual)
  }
  if (isKernelShape(arg)) {
    if (arg.shape instanceof ctx.replicad.Edge) return buildCurve2D(ctx, arg.shape, 'UNQUALIFIED')
    if (shapeKind(arg.shape) === 'Vertex') return { kind: 'point', p: parsePoint2D(arg) }
    throw new TypeError(`Invalid tangency: ${arg.kind}`)
  }
  if (Array.isArray(arg) && typeof arg[0] !== 'number') {
    throw new TypeError(`Invalid tangency: ${JSON.stringify(arg)}`)
  }
  return { kind: 'point', p: parsePoint2D(arg) }
}

function parseArcTangencyArg(ctx: KernelContext, arg: any): TangencyTarget {
  if (arg instanceof KernelAxis || arg?.__cadValue === 'Axis') {
    return buildCurve2D(ctx, axisToLongEdge(ctx, arg), 'UNQUALIFIED', true)
  }
  if (Array.isArray(arg) && arg.length === 2 && (isKernelShape(arg[0]) || arg[0] instanceof KernelAxis || arg[0]?.__cadValue === 'Axis')) {
    const qual = parseQualifier(arg[1])
    if (arg[0] instanceof KernelAxis || arg[0]?.__cadValue === 'Axis') {
      return buildCurve2D(ctx, axisToLongEdge(ctx, arg[0]), qual, true)
    }
    if (!isKernelShape(arg[0]) || !(arg[0].shape instanceof ctx.replicad.Edge)) {
      throw new TypeError('Qualified tangency target must be an Edge or Axis')
    }
    return buildCurve2D(ctx, arg[0].shape, qual)
  }
  if (Array.isArray(arg) && arg.length === 2 && (arg[0] instanceof KernelVector || arg[0]?.__cadValue === 'Vector')) {
    throw new TypeError('Point targets cannot carry a Tangency qualifier')
  }
  if (isKernelShape(arg)) {
    if (arg.shape instanceof ctx.replicad.Edge) return buildCurve2D(ctx, arg.shape, 'UNQUALIFIED')
    if (shapeKind(arg.shape) === 'Vertex') return { kind: 'point', p: parsePoint2D(arg) }
    throw new TypeError(`Invalid tangency target kind ${arg.kind}`)
  }
  if (Array.isArray(arg) && typeof arg[0] !== 'number') {
    throw new TypeError('Invalid tangency target')
  }
  return { kind: 'point', p: parsePoint2D(arg) }
}

function dedupeEdges(edges: Edge[]): Edge[] {
  const unique: Edge[] = []
  for (const e of edges) {
    const a = tuple(e.startPoint)
    const b = tuple(e.endPoint)
    const m = tuple(e.pointAt(0.5))
    const dup = unique.some(other => {
      const oa = tuple(other.startPoint)
      const ob = tuple(other.endPoint)
      const om = tuple(other.pointAt(0.5))
      return (
        norm(minus(m, om)) < 1e-4 &&
        ((norm(minus(a, oa)) < 1e-4 && norm(minus(b, ob)) < 1e-4) ||
          (norm(minus(a, ob)) < 1e-4 && norm(minus(b, oa)) < 1e-4))
      )
    })
    if (!dup) unique.push(e)
  }
  return unique
}

function solveOrientedTangentLines(ctx: KernelContext, curve: Curve2D, refAxis: KernelAxis, angleRad: number): Edge[] {
  const refDir = vectorTuple(refAxis.direction)
  if (Math.abs(Math.abs(refDir[2]) - 1) < 1e-7 || Math.hypot(refDir[0], refDir[1]) < 1e-7) {
    throw new RangeError("reference Axis can't be perpendicular to Plane.XY")
  }
  const refPos = vectorTuple(refAxis.position)
  const refP: P2 = [refPos[0], refPos[1]]
  const refD = unit2([refDir[0], refDir[1]])
  const thetaRef = Math.atan2(refD[1], refD[0])
  const thetaAbs = thetaRef + angleRad
  const dir: P2 = [Math.cos(thetaAbs), Math.sin(thetaAbs)]

  // Parallel to reference axis -> no finite intersection
  const denom = cross2(dir, refD)
  if (Math.abs(denom) < 1e-9) return []

  const uCandidates: number[] = []
  const fn = (u: number) => cross2(curve.eval(u).t, dir)
  const N = 128
  const vals: number[] = []
  for (let i = 0; i <= N; i++) vals.push(fn(i / N))
  for (let i = 0; i < N; i++) {
    const f0 = vals[i]!
    const f1 = vals[i + 1]!
    if (Math.abs(f0) <= 1e-8) uCandidates.push(i / N)
    if ((f0 < 0 && f1 > 0) || (f0 > 0 && f1 < 0) || Math.abs(f1) <= 1e-8) {
      // Guard periodic tangent jump across +/-1
      const mid = fn((i + 0.5) / N)
      if (Math.abs(mid) < 0.8) uCandidates.push(bisect1D(fn, i / N, (i + 1) / N))
    }
  }

  const out: Edge[] = []
  for (const u of uCandidates) {
    const ev = curve.eval(u)
    if (Math.abs(cross2(ev.t, dir)) > 1e-5) continue
    if (!checkLineQualifier(curve, u, dir)) continue
    const tLine = cross2(sub2(refP, ev.p), refD) / denom
    const isect = add2(ev.p, scale2(dir, tLine))
    if (dist2(ev.p, isect) <= TOL) continue
    out.push(ctx.replicad.makeLine([ev.p[0], ev.p[1], 0], [isect[0], isect[1], 0]))
  }
  return dedupeEdges(out)
}

function solveCurvePointTangentLines(ctx: KernelContext, curve: Curve2D, pt: P2): { edges: Edge[]; hadInfinite: boolean } {
  if (curve.line) throw new Error('Unable to find common tangent line(s)')
  if (curve.circle) {
    const d = dist2(pt, curve.circle.center)
    if (d <= curve.circle.radius + TOL) {
      throw new Error('Unable to find common tangent line(s)')
    }
  }

  const fn = (u: number) => {
    const ev = curve.eval(u)
    return cross2(unit2(sub2(pt, ev.p)), ev.t)
  }
  const N = 160
  const vals: number[] = []
  for (let i = 0; i <= N; i++) vals.push(fn(i / N))
  const uRoots: number[] = []
  for (let i = 0; i < N; i++) {
    const f0 = vals[i]!
    const f1 = vals[i + 1]!
    if (Math.abs(f0) <= 1e-8) uRoots.push(i / N)
    if ((f0 < 0 && f1 > 0) || (f0 > 0 && f1 < 0) || Math.abs(f1) <= 1e-8) {
      if (Math.abs(fn((i + 0.5) / N)) < 0.8) uRoots.push(bisect1D(fn, i / N, (i + 1) / N))
    }
  }

  const out: Edge[] = []
  let hadAny = false
  for (const u of uRoots) {
    const ev = curve.eval(u)
    const sep = dist2(ev.p, pt)
    if (sep <= TOL) continue
    const lineDir = unit2(sub2(pt, ev.p))
    if (Math.abs(cross2(lineDir, ev.t)) > 1e-4) continue
    hadAny = true
    if (!checkLineQualifier(curve, u, lineDir)) continue
    out.push(ctx.replicad.makeLine([ev.p[0], ev.p[1], 0], [pt[0], pt[1], 0]))
  }
  if (!hadAny) throw new Error('Unable to find common tangent line(s)')
  return { edges: dedupeEdges(out), hadInfinite: hadAny }
}

function solveTwoCurveTangentLines(ctx: KernelContext, c1: Curve2D, c2: Curve2D): Edge[] {
  if (c1.line && c2.line) throw new Error('Unable to find common tangent line(s)')

  // Exact analytical fast-path for two circles/circular arcs
  if (c1.circle && c2.circle) {
    const a = c1.circle
    const b = c2.circle
    const delta = sub2(b.center, a.center)
    const d = norm2(delta)
    if (d < TOL) {
      if (Math.abs(a.radius - b.radius) < TOL) return []
      throw new Error('Unable to find common tangent line(s)')
    }
    const u = unit2(delta)
    const perp: P2 = [-u[1], u[0]]
    const out: Edge[] = []
    let hadInfinite = false
    for (const sign of [1, -1]) {
      const h = (a.radius - sign * b.radius) / d
      if (Math.abs(h) > 1) continue
      hadInfinite = true
      const root = Math.sqrt(Math.max(0, 1 - h * h))
      for (const side of [-1, 1]) {
        const n = add2(scale2(u, h), scale2(perp, side * root))
        const p1 = add2(a.center, scale2(n, a.radius))
        const p2 = add2(b.center, scale2(n, sign * b.radius))
        if (dist2(p1, p2) <= TOL) continue
        const u1 = pointOnCurveParam(c1, p1)
        const u2 = pointOnCurveParam(c2, p2)
        if (u1 == null || u2 == null) continue
        const lineDir = unit2(sub2(p2, p1))
        if (!checkLineQualifier(c1, u1, lineDir) || !checkLineQualifier(c2, u2, lineDir)) continue
        out.push(ctx.replicad.makeLine([p1[0], p1[1], 0], [p2[0], p2[1], 0]))
      }
    }
    if (!hadInfinite) throw new Error('Unable to find common tangent line(s)')
    return dedupeEdges(out)
  }

  // General two-curve common tangent solver via tangent-angle matching + 2x2 Newton polish
  if (c1.line || c2.line) throw new Error('Unable to find common tangent line(s)')
  const seeds: [number, number][] = []
  for (let i = 0; i < c1.samples.length; i++) {
    const s1 = c1.samples[i]!
    for (let j = 0; j < c2.samples.length; j++) {
      const s2 = c2.samples[j]!
      if (Math.abs(cross2(s1.t, s2.t)) > 0.18) continue
      const chord = sub2(s2.p, s1.p)
      const len = norm2(chord)
      if (len < 1e-4) continue
      if (Math.abs(dot2(chord, s1.nLeft)) / len < 0.15) {
        seeds.push([s1.u, s2.u])
      }
    }
  }

  const out: Edge[] = []
  for (const [u1Seed, u2Seed] of seeds) {
    let u1 = u1Seed
    let u2 = u2Seed
    const eps = 1e-6
    for (let it = 0; it < 14; it++) {
      const e1 = c1.eval(u1)
      const e2 = c2.eval(u2)
      const diff = sub2(e2.p, e1.p)
      const f1 = dot2(diff, e1.nLeft)
      const f2 = dot2(diff, e2.nLeft)
      if (Math.abs(f1) < 1e-10 && Math.abs(f2) < 1e-10) break

      const e1p = c1.eval(Math.min(1, u1 + eps))
      const e1m = c1.eval(Math.max(0, u1 - eps))
      const du1 = Math.max(1e-9, Math.min(1, u1 + eps) - Math.max(0, u1 - eps))
      const e2p = c2.eval(Math.min(1, u2 + eps))
      const e2m = c2.eval(Math.max(0, u2 - eps))
      const du2 = Math.max(1e-9, Math.min(1, u2 + eps) - Math.max(0, u2 - eps))

      const j11 = (dot2(sub2(e2.p, e1p.p), e1p.nLeft) - dot2(sub2(e2.p, e1m.p), e1m.nLeft)) / du1
      const j12 = (dot2(sub2(e2p.p, e1.p), e1.nLeft) - dot2(sub2(e2m.p, e1.p), e1.nLeft)) / du2
      const j21 = (dot2(sub2(e2.p, e1p.p), e2.nLeft) - dot2(sub2(e2.p, e1m.p), e2.nLeft)) / du1
      const j22 = (dot2(sub2(e2p.p, e1.p), e2p.nLeft) - dot2(sub2(e2m.p, e1.p), e2m.nLeft)) / du2

      const det = j11 * j22 - j12 * j21
      if (Math.abs(det) < 1e-14) break
      const step1 = (f1 * j22 - f2 * j12) / det
      const step2 = (j11 * f2 - j21 * f1) / det
      u1 = Math.max(0, Math.min(1, u1 - step1))
      u2 = Math.max(0, Math.min(1, u2 - step2))
    }

    const e1 = c1.eval(u1)
    const e2 = c2.eval(u2)
    const sep = dist2(e1.p, e2.p)
    if (sep <= TOL) continue
    const lineDir = unit2(sub2(e2.p, e1.p))
    if (Math.abs(cross2(lineDir, e1.t)) > 1e-4 || Math.abs(cross2(lineDir, e2.t)) > 1e-4) continue
    if (!checkLineQualifier(c1, u1, lineDir) || !checkLineQualifier(c2, u2, lineDir)) continue
    out.push(ctx.replicad.makeLine([e1.p[0], e1.p[1], 0], [e2.p[0], e2.p[1], 0]))
  }

  if (!out.length) throw new Error('Unable to find common tangent line(s)')
  return dedupeEdges(out)
}

/** Direct API `Edge.make_constrained_lines`. */
export function makeConstrainedLines(
  ctx: KernelContext,
  args: any[],
  kwargs: Record<string, any>,
): KernelShape[] & { readonly __cadValue: 'ShapeList' } {
  const rest = { ...kwargs }
  let t1 = args.length > 0 ? args[0] : undefined
  let t2 = args.length > 1 ? args[1] : undefined
  if ('tangency_one' in rest) {
    t1 = rest.tangency_one
    delete rest.tangency_one
  }
  if ('tangency_two' in rest) {
    t2 = rest.tangency_two
    delete rest.tangency_two
  }
  const angle = rest.angle
  const direction = rest.direction
  delete rest.angle
  delete rest.direction
  const extraKeys = Object.keys(rest)
  if (extraKeys.length) throw new TypeError(`Unexpected argument(s): ${extraKeys.join(', ')}`)

  const rawTargets = [t1, t2].filter(v => v !== undefined && v !== null)
  if (rawTargets.length !== 2) throw new TypeError('Provide exactly 2 tangency targets.')

  const isRef = angle != null || direction != null
  const parsed = rawTargets.map((arg, idx) => parseLineTangencyArg(ctx, arg, idx === 1 && isRef))
  const sorted = [...parsed].sort((a, b) => {
    const score = (x: any) => (x instanceof KernelAxis || x?.__cadValue === 'Axis' || x.kind === 'point' ? 1 : 0)
    return score(a) - score(b)
  })

  let edges: Edge[]
  if (isRef) {
    const first = sorted[0]
    const second = sorted[1]
    if (!first || (first as any).kind !== 'curve') throw new TypeError('First tangency must be an Edge')
    if (!(second instanceof KernelAxis || (second as any)?.__cadValue === 'Axis')) {
      throw new TypeError('Second tangency must be a reference Axis when angle or direction is provided')
    }
    const angRad =
      angle != null
        ? Number(angle) * RAD
        : (() => {
            const d = tuple(direction)
            return Math.atan2(d[1], d[0])
          })()
    edges = solveOrientedTangentLines(ctx, first as Curve2D, second as KernelAxis, angRad)
  } else {
    const first = sorted[0]
    const second = sorted[1]
    if (!first || (first as any).kind !== 'curve') throw new TypeError('At least one curve tangency target is required')
    if ((second as any).kind === 'point') {
      edges = solveCurvePointTangentLines(ctx, first as Curve2D, (second as Point2DTarget).p).edges
    } else {
      edges = solveTwoCurveTangentLines(ctx, first as Curve2D, second as Curve2D)
    }
  }

  return kernelShapeList(edges.map(e => shapeValue(e, 'Edge')))
}

// ============================================================================
// ConstrainedArcs Solvers
// ============================================================================

interface LocusPolyline {
  samples: { u: number; p: P2 }[]
  eval: (u: number) => P2
}

function targetRadiusLoci(target: TangencyTarget, radius: number): LocusPolyline[] {
  if (target.kind === 'point') {
    const N = 128
    const evalFn = (u: number): P2 => [
      target.p[0] + radius * Math.cos(2 * Math.PI * u),
      target.p[1] + radius * Math.sin(2 * Math.PI * u),
    ]
    const samples = Array.from({ length: N + 1 }, (_, i) => ({ u: i / N, p: evalFn(i / N) }))
    return [{ samples, eval: evalFn }]
  }

  const signs = allowedCircleSigns(target, radius)
  return signs.map(sign => {
    const evalFn = (u: number): P2 => {
      const ev = target.eval(u)
      return add2(ev.p, scale2(ev.nLeft, sign * radius))
    }
    const samples = target.samples.map(s => ({ u: s.u, p: add2(s.p, scale2(s.nLeft, sign * radius)) }))
    return { samples, eval: evalFn }
  })
}

function intersectTwoLoci(l1: LocusPolyline, l2: LocusPolyline): P2[] {
  const seeds: [number, number][] = []
  for (let i = 0; i < l1.samples.length - 1; i++) {
    const a0 = l1.samples[i]!.p
    const a1 = l1.samples[i + 1]!.p
    const minAx = Math.min(a0[0], a1[0]) - 0.05
    const maxAx = Math.max(a0[0], a1[0]) + 0.05
    const minAy = Math.min(a0[1], a1[1]) - 0.05
    const maxAy = Math.max(a0[1], a1[1]) + 0.05
    const da = sub2(a1, a0)

    for (let j = 0; j < l2.samples.length - 1; j++) {
      const b0 = l2.samples[j]!.p
      const b1 = l2.samples[j + 1]!.p
      if (
        Math.max(b0[0], b1[0]) < minAx ||
        Math.min(b0[0], b1[0]) > maxAx ||
        Math.max(b0[1], b1[1]) < minAy ||
        Math.min(b0[1], b1[1]) > maxAy
      ) {
        continue
      }
      const db = sub2(b1, b0)
      const denom = cross2(da, db)
      if (Math.abs(denom) > 1e-12) {
        const w = sub2(b0, a0)
        const t = cross2(w, db) / denom
        const s = cross2(w, da) / denom
        if (t >= -0.15 && t <= 1.15 && s >= -0.15 && s <= 1.15) {
          const u1 = l1.samples[i]!.u + Math.max(0, Math.min(1, t)) * (l1.samples[i + 1]!.u - l1.samples[i]!.u)
          const u2 = l2.samples[j]!.u + Math.max(0, Math.min(1, s)) * (l2.samples[j + 1]!.u - l2.samples[j]!.u)
          seeds.push([u1, u2])
          continue
        }
      }
      if (dist2(a0, b0) < 0.05) seeds.push([l1.samples[i]!.u, l2.samples[j]!.u])
    }
  }

  const centers: P2[] = []
  for (const [u10, u20] of seeds) {
    let u1 = u10
    let u2 = u20
    const eps = 1e-6
    for (let it = 0; it < 14; it++) {
      const p1 = l1.eval(u1)
      const p2 = l2.eval(u2)
      const fx = p1[0] - p2[0]
      const fy = p1[1] - p2[1]
      if (Math.hypot(fx, fy) < 1e-11) break

      const p1p = l1.eval(Math.min(1, u1 + eps))
      const p1m = l1.eval(Math.max(0, u1 - eps))
      const du1 = Math.max(1e-9, Math.min(1, u1 + eps) - Math.max(0, u1 - eps))
      const p2p = l2.eval(Math.min(1, u2 + eps))
      const p2m = l2.eval(Math.max(0, u2 - eps))
      const du2 = Math.max(1e-9, Math.min(1, u2 + eps) - Math.max(0, u2 - eps))

      const j11 = (p1p[0] - p1m[0]) / du1
      const j21 = (p1p[1] - p1m[1]) / du1
      const j12 = -(p2p[0] - p2m[0]) / du2
      const j22 = -(p2p[1] - p2m[1]) / du2
      const det = j11 * j22 - j12 * j21
      if (Math.abs(det) < 1e-14) break
      u1 = Math.max(0, Math.min(1, u1 - (fx * j22 - fy * j12) / det))
      u2 = Math.max(0, Math.min(1, u2 - (j11 * fy - j21 * fx) / det))
    }
    const p1 = l1.eval(u1)
    const p2 = l2.eval(u2)
    if (dist2(p1, p2) <= 1e-5) {
      const c: P2 = [0.5 * (p1[0] + p2[0]), 0.5 * (p1[1] + p2[1])]
      if (!centers.some(existing => dist2(existing, c) < 1e-4)) centers.push(c)
    }
  }
  return centers
}

function contactPointForCenter(target: TangencyTarget, center: P2, radius: number): P2 | null {
  if (target.kind === 'point') {
    return Math.abs(dist2(target.p, center) - radius) <= 1e-4 ? target.p : null
  }
  if (target.line) {
    const rel = sub2(center, target.line.a)
    const perpDist = Math.abs(dot2(rel, target.line.nLeft))
    if (Math.abs(perpDist - radius) > 1e-4) return null
    const s = dot2(rel, target.line.dir)
    if (!target.isInfiniteAxis && (s < -1e-4 || s > target.line.length + 1e-4)) return null
    const u = Math.max(0, Math.min(1, s / target.line.length))
    if (!checkCircleSolutionQualifier(target, u, center, radius)) return null
    return add2(target.line.a, scale2(target.line.dir, s))
  }
  if (target.circle) {
    const tc = target.circle
    const d = dist2(center, tc.center)
    const dir = d > 1e-9 ? unit2(sub2(center, tc.center)) : ([1, 0] as P2)
    const candidates: P2[] = []
    if (Math.abs(d - (tc.radius + radius)) <= 1e-4) candidates.push(add2(tc.center, scale2(dir, tc.radius)))
    if (Math.abs(d - Math.abs(tc.radius - radius)) <= 1e-4) {
      const contactDir = tc.radius >= radius ? dir : scale2(dir, -1)
      candidates.push(add2(tc.center, scale2(contactDir, tc.radius)))
    }
    for (const p of candidates) {
      const u = pointOnCurveParam(target, p, 1e-3)
      if (u != null && checkCircleSolutionQualifier(target, u, center, radius)) return p
    }
    return null
  }

  // General smooth curve: find normal foot with distance == radius
  let bestU: number | null = null
  let bestErr = Infinity
  for (let i = 0; i < target.samples.length; i++) {
    const step = 1 / (target.samples.length - 1)
    const s = target.samples[i]!
    if (Math.abs(dist2(s.p, center) - radius) < 0.25) {
      const uStar = goldenMin1D(u => Math.abs(dist2(target.eval(u).p, center) - radius) + Math.abs(dot2(sub2(center, target.eval(u).p), target.eval(u).t)), Math.max(0, s.u - step), Math.min(1, s.u + step), 36)
      const ev = target.eval(uStar)
      const err = Math.abs(dist2(ev.p, center) - radius) + Math.abs(dot2(sub2(center, ev.p), ev.t))
      if (err < bestErr) {
        bestErr = err
        bestU = uStar
      }
    }
  }
  if (bestU != null && bestErr <= 1e-4 && checkCircleSolutionQualifier(target, bestU, center, radius)) {
    return target.eval(bestU).p
  }
  return null
}

function buildSagittaArcs(
  ctx: KernelContext,
  center: P2,
  radius: number,
  p1: P2,
  p2: P2,
  sagittaMode: string,
): KernelShape[] {
  const wp = workplane(ctx)
  const u1 = ((Math.atan2(p1[1] - center[1], p1[0] - center[0]) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  const u2 = ((Math.atan2(p2[1] - center[1], p2[0] - center[0]) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  let delta = u2 - u1
  if (delta < 0) delta += 2 * Math.PI
  if (delta <= TOL || Math.abs(2 * Math.PI - delta) <= TOL) return []

  const makeCCWArc = (startRad: number, spanRad: number): KernelShape => {
    const startDeg = startRad / RAD
    const spanDeg = spanRad / RAD
    const at = (deg: number): P =>
      localPoint(wp, [center[0] + radius * Math.cos(deg * RAD), center[1] + radius * Math.sin(deg * RAD), 0])
    const edge = ctx.replicad.makeThreePointArc(at(startDeg), at(startDeg + spanDeg / 2), at(startDeg + spanDeg))
    return Object.assign(shapeValue(edge, 'Edge'), { arcCenter: localPoint(wp, [center[0], center[1], 0]), radius })
  }

  const arcA = makeCCWArc(u1, delta)
  const arcB = makeCCWArc(u2, 2 * Math.PI - delta)
  const sorted = delta <= Math.PI ? [arcA, arcB] : [arcB, arcA]
  if (sagittaMode === 'BOTH') return [arcA, arcB]
  return [sagittaMode === 'LONG' ? sorted[1]! : sorted[0]!]
}

function makeFullXYCircle(ctx: KernelContext, center: P2, radius: number): KernelShape {
  const wp = workplane(ctx)
  const worldCenter = localPoint(wp, [center[0], center[1], 0])
  const edge = ctx.replicad.makeCircle(radius, worldCenter, tuple(wp.zDir))
  return Object.assign(shapeValue(edge, 'Edge'), { arcCenter: worldCenter, radius })
}

function untrimmedClone(ctx: KernelContext, t: TangencyTarget): TangencyTarget {
  if (t.kind === 'point') return t
  if (t.line) {
    const a = sub2(t.line.a, scale2(t.line.dir, 2000))
    const b = add2(t.line.a, scale2(t.line.dir, 2000))
    return buildCurve2D(ctx, ctx.replicad.makeLine([a[0], a[1], 0], [b[0], b[1], 0]), t.qualifier, true)
  }
  if (t.circle && !t.circle.isClosed) {
    const full = ctx.replicad.makeCircle(t.circle.radius, [t.circle.center[0], t.circle.center[1], 0], [0, 0, t.circle.ccw ? 1 : -1])
    return buildCurve2D(ctx, full, t.qualifier)
  }
  return t
}

function solve2TanRadArcs(
  ctx: KernelContext,
  t1: TangencyTarget,
  t2: TangencyTarget,
  radius: number,
  sagitta: string,
): KernelShape[] {
  const u1 = untrimmedClone(ctx, t1)
  const u2 = untrimmedClone(ctx, t2)
  const loci1 = targetRadiusLoci(u1, radius)
  const loci2 = targetRadiusLoci(u2, radius)
  const rawCenters: P2[] = []
  for (const l1 of loci1) {
    for (const l2 of loci2) {
      for (const c of intersectTwoLoci(l1, l2)) {
        if (!rawCenters.some(existing => dist2(existing, c) < 1e-4)) rawCenters.push(c)
      }
    }
  }
  if (!rawCenters.length) throw new Error('Unable to find a tangent arc')

  const out: KernelShape[] = []
  for (const center of rawCenters) {
    const p1 = contactPointForCenter(t1, center, radius)
    const p2 = contactPointForCenter(t2, center, radius)
    if (!p1 || !p2) continue
    out.push(...buildSagittaArcs(ctx, center, radius, p1, p2, sagitta))
  }
  return out
}

function signedTargetBranches(
  target: TangencyTarget,
  center: P2,
  untrimmed = false,
): { dist: number; grad: P2; contact: P2; validTrim: boolean }[] {
  if (target.kind === 'point') {
    const d = dist2(center, target.p)
    const grad = d > 1e-12 ? unit2(sub2(center, target.p)) : ([1, 0] as P2)
    return [{ dist: d, grad, contact: target.p, validTrim: true }]
  }
  if (target.line) {
    const rel = sub2(center, target.line.a)
    const sd = dot2(rel, target.line.nLeft)
    const s = dot2(rel, target.line.dir)
    const contact = add2(target.line.a, scale2(target.line.dir, s))
    const inTrim = untrimmed || target.isInfiniteAxis || (s >= -1e-4 && s <= target.line.length + 1e-4)
    const signs = allowedCircleSigns(target)
    return signs.map(sign => ({
      dist: sign * sd,
      grad: scale2(target.line!.nLeft, sign),
      contact,
      validTrim: inTrim,
    }))
  }
  if (target.circle) {
    const tc = target.circle
    const d = dist2(center, tc.center)
    const radDir = d > 1e-12 ? unit2(sub2(center, tc.center)) : ([1, 0] as P2)
    const out: { dist: number; grad: P2; contact: P2; validTrim: boolean }[] = []
    if (target.qualifier === 'UNQUALIFIED' || target.qualifier === 'OUTSIDE') {
      const rExt = d - tc.radius
      const pExt = add2(tc.center, scale2(radDir, tc.radius))
      const inTrim = untrimmed || tc.isClosed || pointOnCurveParam(target, pExt, 1e-3) != null
      out.push({ dist: rExt, grad: radDir, contact: pExt, validTrim: inTrim })
    }
    if (target.qualifier === 'UNQUALIFIED' || target.qualifier === 'ENCLOSED') {
      const rEnc = tc.radius - d
      const pEnc = add2(tc.center, scale2(radDir, tc.radius))
      const inTrim = untrimmed || tc.isClosed || pointOnCurveParam(target, pEnc, 1e-3) != null
      out.push({ dist: rEnc, grad: scale2(radDir, -1), contact: pEnc, validTrim: inTrim })
    }
    if (target.qualifier === 'UNQUALIFIED' || target.qualifier === 'ENCLOSING') {
      const rEncl = d + tc.radius
      const pEncl = sub2(tc.center, scale2(radDir, tc.radius))
      const inTrim = untrimmed || tc.isClosed || pointOnCurveParam(target, pEncl, 1e-3) != null
      out.push({ dist: rEncl, grad: radDir, contact: pEncl, validTrim: inTrim })
    }
    return out
  }

  // General curve: project center to closest normal foot(s)
  const uFoot = goldenMin1D(u => dist2(target.eval(u).p, center), 0, 1, 36)
  const ev = target.eval(uFoot)
  const sd = dot2(sub2(center, ev.p), ev.nLeft)
  return allowedCircleSigns(target).map(sign => ({
    dist: sign * sd,
    grad: scale2(ev.nLeft, sign),
    contact: ev.p,
    validTrim: true,
  }))
}

function solve2TanOnArcs(
  ctx: KernelContext,
  t1: TangencyTarget,
  t2: TangencyTarget,
  centerOn: Curve2D,
  sagitta: string,
): KernelShape[] {
  const N = 200
  const rawSolutions: { center: P2; radius: number }[] = []

  const evalDiffBranches = (s: number): number[] => {
    const c = centerOn.eval(s).p
    const b1 = signedTargetBranches(t1, c, true)
    const b2 = signedTargetBranches(t2, c, true)
    const diffs: number[] = []
    for (const x of b1) for (const y of b2) diffs.push(x.dist - y.dist)
    return diffs
  }

  // Sample along center_on locus and refine every zero-crossing of (dist1 - dist2)
  const sampleBranches: number[][] = []
  for (let i = 0; i <= N; i++) sampleBranches.push(evalDiffBranches(i / N))
  const branchCount = Math.min(...sampleBranches.map(b => b.length))

  for (let b = 0; b < branchCount; b++) {
    const fn = (s: number) => evalDiffBranches(s)[b] ?? 1e9
    for (let i = 0; i < N; i++) {
      const f0 = sampleBranches[i]![b]!
      const f1 = sampleBranches[i + 1]![b]!
      let sCand: number | null = null
      if (Math.abs(f0) <= 1e-7) sCand = i / N
      else if ((f0 < 0 && f1 > 0) || (f0 > 0 && f1 < 0) || Math.abs(f1) <= 1e-7) {
        sCand = bisect1D(fn, i / N, (i + 1) / N, 48)
      }
      if (sCand == null) continue
      const c = centerOn.eval(sCand).p
      const b1 = signedTargetBranches(t1, c, true)
      const b2 = signedTargetBranches(t2, c, true)
      for (const x of b1) {
        for (const y of b2) {
          if (x.dist > TOL && Math.abs(x.dist - y.dist) <= 1e-4) {
            const radius = 0.5 * (x.dist + y.dist)
            if (!rawSolutions.some(sol => dist2(sol.center, c) < 1e-4 && Math.abs(sol.radius - radius) < 1e-4)) {
              rawSolutions.push({ center: c, radius })
            }
          }
        }
      }
    }
  }

  if (!rawSolutions.length) {
    throw new Error('Unable to find a tangent arc with center_on constraint')
  }

  const out: KernelShape[] = []
  for (const sol of rawSolutions) {
    if (!centerOn.isInfiniteAxis && pointOnCurveParam(centerOn, sol.center, 1e-4) == null) continue
    const p1 = contactPointForCenter(t1, sol.center, sol.radius)
    const p2 = contactPointForCenter(t2, sol.center, sol.radius)
    if (!p1 || !p2) continue
    out.push(...buildSagittaArcs(ctx, sol.center, sol.radius, p1, p2, sagitta))
  }
  return out
}

function solve3x3(A: number[][], rhs: number[]): [number, number, number] | null {
  const M = A.map((row, i) => [row[0]!, row[1]!, row[2]!, rhs[i]!])
  for (let col = 0; col < 3; col++) {
    let pivot = col
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(M[row]![col]!) > Math.abs(M[pivot]![col]!)) pivot = row
    }
    if (Math.abs(M[pivot]![col]!) < 1e-12) return null
    ;[M[col], M[pivot]] = [M[pivot]!, M[col]!]
    const div = M[col]![col]!
    for (let j = col; j < 4; j++) M[col]![j]! /= div
    for (let row = 0; row < 3; row++) {
      if (row === col) continue
      const factor = M[row]![col]!
      for (let j = col; j < 4; j++) M[row]![j]! -= factor * M[col]![j]!
    }
  }
  return [M[0]![3]!, M[1]![3]!, M[2]![3]!]
}

function solve3TanArcs(
  ctx: KernelContext,
  t1: TangencyTarget,
  t2: TangencyTarget,
  t3: TangencyTarget,
  sagitta: string,
): KernelShape[] {
  const targets = [t1, t2, t3]
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const t of targets) {
    if (t.kind === 'point') {
      minX = Math.min(minX, t.p[0])
      maxX = Math.max(maxX, t.p[0])
      minY = Math.min(minY, t.p[1])
      maxY = Math.max(maxY, t.p[1])
    } else {
      for (const s of t.samples) {
        if (!t.isInfiniteAxis) {
          minX = Math.min(minX, s.p[0])
          maxX = Math.max(maxX, s.p[0])
          minY = Math.min(minY, s.p[1])
          maxY = Math.max(maxY, s.p[1])
        }
      }
    }
  }
  if (!Number.isFinite(minX)) {
    minX = -20
    maxX = 20
    minY = -20
    maxY = 20
  }
  const pad = Math.max(5, 0.5 * Math.hypot(maxX - minX, maxY - minY))
  minX -= pad
  maxX += pad
  minY -= pad
  maxY += pad

  const rawSolutions: { center: P2; radius: number }[] = []
  const pushSol = (center: P2, radius: number) => {
    if (radius <= TOL || !Number.isFinite(radius)) return
    if (!rawSolutions.some(s => dist2(s.center, center) < 1e-4 && Math.abs(s.radius - radius) < 1e-4)) {
      rawSolutions.push({ center, radius })
    }
  }

  // Exact analytical solver when all 3 targets are lines
  if (t1.kind === 'curve' && t1.line && t2.kind === 'curve' && t2.line && t3.kind === 'curve' && t3.line) {
    for (const s1 of allowedCircleSigns(t1)) {
      for (const s2 of allowedCircleSigns(t2)) {
        for (const s3 of allowedCircleSigns(t3)) {
          const n1 = scale2(t1.line.nLeft, s1)
          const n2 = scale2(t2.line.nLeft, s2)
          const n3 = scale2(t3.line.nLeft, s3)
          const sol = solve3x3(
            [
              [n1[0], n1[1], -1],
              [n2[0], n2[1], -1],
              [n3[0], n3[1], -1],
            ],
            [dot2(t1.line.a, n1), dot2(t2.line.a, n2), dot2(t3.line.a, n3)],
          )
          if (sol && sol[2] > TOL) pushSol([sol[0], sol[1]], sol[2])
        }
      }
    }
  } else {
    // Grid-seeded exact 3x3 envelope-gradient Newton solver
    const G = 14
    const seeds: P2[] = []
    for (let ix = 0; ix <= G; ix++) {
      for (let iy = 0; iy <= G; iy++) {
        seeds.push([minX + (ix / G) * (maxX - minX), minY + (iy / G) * (maxY - minY)])
      }
    }

    // Enumerate branch combinations using first seed to learn branch arity
    const bCounts = targets.map(t => Math.max(1, signedTargetBranches(t, [0.123, -0.456], true).length))
    for (let b1 = 0; b1 < bCounts[0]!; b1++) {
      for (let b2 = 0; b2 < bCounts[1]!; b2++) {
        for (let b3 = 0; b3 < bCounts[2]!; b3++) {
          for (const seed of seeds) {
            let cx = seed[0]
            let cy = seed[1]
            const init1 = signedTargetBranches(t1, seed, true)[b1]
            const init2 = signedTargetBranches(t2, seed, true)[b2]
            const init3 = signedTargetBranches(t3, seed, true)[b3]
            if (!init1 || !init2 || !init3) continue
            let r = (init1.dist + init2.dist + init3.dist) / 3
            if (Math.max(Math.abs(init1.dist - r), Math.abs(init2.dist - r), Math.abs(init3.dist - r)) > pad * 1.5) {
              continue
            }

            let converged = false
            for (let it = 0; it < 16; it++) {
              const br1 = signedTargetBranches(t1, [cx, cy], true)[b1]
              const br2 = signedTargetBranches(t2, [cx, cy], true)[b2]
              const br3 = signedTargetBranches(t3, [cx, cy], true)[b3]
              if (!br1 || !br2 || !br3) break
              const f1 = br1.dist - r
              const f2 = br2.dist - r
              const f3 = br3.dist - r
              if (Math.max(Math.abs(f1), Math.abs(f2), Math.abs(f3)) < 1e-10) {
                converged = true
                break
              }
              const step = solve3x3(
                [
                  [br1.grad[0], br1.grad[1], -1],
                  [br2.grad[0], br2.grad[1], -1],
                  [br3.grad[0], br3.grad[1], -1],
                ],
                [f1, f2, f3],
              )
              if (!step) break
              cx -= step[0]
              cy -= step[1]
              r -= step[2]
              if (Math.hypot(step[0], step[1]) > pad * 4) break
            }
            if (converged && r > TOL) {
              const br1 = signedTargetBranches(t1, [cx, cy], true)[b1]
              const br2 = signedTargetBranches(t2, [cx, cy], true)[b2]
              const br3 = signedTargetBranches(t3, [cx, cy], true)[b3]
              if (
                br1 &&
                br2 &&
                br3 &&
                Math.abs(br1.dist - r) < 1e-5 &&
                Math.abs(br2.dist - r) < 1e-5 &&
                Math.abs(br3.dist - r) < 1e-5
              ) {
                pushSol([cx, cy], r)
              }
            }
          }
        }
      }
    }
  }

  if (!rawSolutions.length) {
    throw new Error('Unable to find a circle tangent to all three objects')
  }

  const out: KernelShape[] = []
  for (const sol of rawSolutions) {
    const p1 = contactPointForCenter(t1, sol.center, sol.radius)
    const p2 = contactPointForCenter(t2, sol.center, sol.radius)
    const p3 = contactPointForCenter(t3, sol.center, sol.radius)
    if (!p1 || !p2 || !p3) continue
    out.push(...buildSagittaArcs(ctx, sol.center, sol.radius, p1, p2, sagitta))
  }
  return out
}

function solveTanCenArcs(ctx: KernelContext, t1: TangencyTarget, centerVal: any): KernelShape[] {
  const c2d = parsePoint2D(centerVal)
  if (t1.kind === 'point') {
    const r = dist2(t1.p, c2d)
    if (r <= TOL) return []
    return [makeFullXYCircle(ctx, c2d, r)]
  }

  const radii: number[] = []
  const addRadius = (r: number, u: number) => {
    if (r <= TOL) return
    if (!checkCircleSolutionQualifier(t1, u, c2d, r)) return
    if (!radii.some(existing => Math.abs(existing - r) < 1e-5)) radii.push(r)
  }

  if (t1.line) {
    const rel = sub2(c2d, t1.line.a)
    const s = dot2(rel, t1.line.dir)
    if (t1.isInfiniteAxis || (s >= -1e-4 && s <= t1.line.length + 1e-4)) {
      const u = Math.max(0, Math.min(1, s / t1.line.length))
      addRadius(Math.abs(dot2(rel, t1.line.nLeft)), u)
    }
  } else if (t1.circle) {
    const d = dist2(c2d, t1.circle.center)
    const dir = d > 1e-9 ? unit2(sub2(c2d, t1.circle.center)) : ([1, 0] as P2)
    for (const p of [add2(t1.circle.center, scale2(dir, t1.circle.radius)), sub2(t1.circle.center, scale2(dir, t1.circle.radius))]) {
      const u = pointOnCurveParam(t1, p, 1e-3)
      if (u != null) addRadius(dist2(c2d, p), u)
    }
  } else {
    const fn = (u: number) => {
      const ev = t1.eval(u)
      return dot2(sub2(ev.p, c2d), ev.t)
    }
    const N = 128
    const vals = Array.from({ length: N + 1 }, (_, i) => fn(i / N))
    for (let i = 0; i < N; i++) {
      if (Math.abs(vals[i]!) <= 1e-7) addRadius(dist2(t1.eval(i / N).p, c2d), i / N)
      if ((vals[i]! < 0 && vals[i + 1]! > 0) || (vals[i]! > 0 && vals[i + 1]! < 0)) {
        const uStar = bisect1D(fn, i / N, (i + 1) / N)
        addRadius(dist2(t1.eval(uStar).p, c2d), uStar)
      }
    }
  }

  return radii.map(r => makeFullXYCircle(ctx, c2d, r))
}

function solveTanOnRadArcs(
  ctx: KernelContext,
  t1: TangencyTarget,
  centerOn: Curve2D,
  radius: number,
): KernelShape[] {
  const u1 = untrimmedClone(ctx, t1)
  const uOn = untrimmedClone(ctx, centerOn) as Curve2D
  const loci = targetRadiusLoci(u1, radius)
  const onLocus: LocusPolyline = {
    samples: uOn.samples.map(s => ({ u: s.u, p: s.p })),
    eval: u => uOn.eval(u).p,
  }
  const rawCenters: P2[] = []
  for (const loc of loci) {
    for (const c of intersectTwoLoci(loc, onLocus)) {
      if (!rawCenters.some(existing => dist2(existing, c) < 1e-4)) rawCenters.push(c)
    }
  }
  if (!rawCenters.length) throw new Error('Unable to find circle(s) for TanOnRad constraints')

  const out: KernelShape[] = []
  for (const c of rawCenters) {
    if (!centerOn.isInfiniteAxis && pointOnCurveParam(centerOn, c, 1e-4) == null) continue
    if (!contactPointForCenter(t1, c, radius)) continue
    out.push(makeFullXYCircle(ctx, c, radius))
  }
  return out
}

function parseCenterOnCurve(ctx: KernelContext, centerOnArg: any): Curve2D {
  const raw = Array.isArray(centerOnArg) && centerOnArg.length === 2 ? centerOnArg[0] : centerOnArg
  if (raw instanceof KernelAxis || raw?.__cadValue === 'Axis') {
    return buildCurve2D(ctx, axisToLongEdge(ctx, raw), 'UNQUALIFIED', true)
  }
  if (isKernelShape(raw) && raw.shape instanceof ctx.replicad.Edge) {
    return buildCurve2D(ctx, raw.shape, 'UNQUALIFIED')
  }
  throw new TypeError('center_on must be an Edge or Axis')
}

/** Direct API `Edge.make_constrained_arcs`. */
export function makeConstrainedArcs(
  ctx: KernelContext,
  args: any[],
  kwargs: Record<string, any>,
): KernelShape[] & { readonly __cadValue: 'ShapeList' } {
  const rest = { ...kwargs }
  let t1 = args.length > 0 ? args[0] : undefined
  let t2 = args.length > 1 ? args[1] : undefined
  let t3 = args.length > 2 ? args[2] : undefined
  if ('tangency_one' in rest) {
    t1 = rest.tangency_one
    delete rest.tangency_one
  }
  if ('tangency_two' in rest) {
    t2 = rest.tangency_two
    delete rest.tangency_two
  }
  if ('tangency_three' in rest) {
    t3 = rest.tangency_three
    delete rest.tangency_three
  }
  const radius = rest.radius
  const center = rest.center
  const centerOn = rest.center_on
  const sagitta = enumName(rest.sagitta ?? 'SHORT')
  delete rest.radius
  delete rest.center
  delete rest.center_on
  delete rest.sagitta

  const extraKeys = Object.keys(rest)
  if (extraKeys.length) throw new TypeError(`Unexpected argument(s): ${extraKeys.join(', ')}`)

  const rawTargets = [t1, t2, t3].filter(v => v !== undefined && v !== null)
  if (rawTargets.length < 1 || rawTargets.length > 3) {
    throw new TypeError('Provide 1 to 3 tangency targets.')
  }
  if (radius != null && (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0)) {
    throw new RangeError('radius must be > 0.0')
  }

  // Sort so point targets come after curve targets, matching build123d
  const parsed = rawTargets
    .map(arg => parseArcTangencyArg(ctx, arg))
    .sort((a, b) => (a.kind === 'point' ? 1 : 0) - (b.kind === 'point' ? 1 : 0))

  const tanCount = parsed.length
  let results: KernelShape[]

  if (tanCount === 2 && radius != null && center == null && centerOn == null) {
    results = solve2TanRadArcs(ctx, parsed[0]!, parsed[1]!, radius, sagitta)
  } else if (tanCount === 2 && centerOn != null && radius == null && center == null) {
    results = solve2TanOnArcs(ctx, parsed[0]!, parsed[1]!, parseCenterOnCurve(ctx, centerOn), sagitta)
  } else if (tanCount === 3 && radius == null && center == null && centerOn == null) {
    results = solve3TanArcs(ctx, parsed[0]!, parsed[1]!, parsed[2]!, sagitta)
  } else if (tanCount === 1 && center != null && radius == null && centerOn == null) {
    results = solveTanCenArcs(ctx, parsed[0]!, center)
  } else if (tanCount === 1 && centerOn != null && radius != null && center == null) {
    results = solveTanOnRadArcs(ctx, parsed[0]!, parseCenterOnCurve(ctx, centerOn), radius)
  } else {
    throw new Error('Unsupported or ambiguous combination of constraints.')
  }

  return kernelShapeList(results)
}
