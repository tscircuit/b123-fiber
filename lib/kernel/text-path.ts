import type { Edge, Plane, Wire } from 'replicad'
import type { KernelContext } from './types'

type Span = { a: number; b: number; start: number; end: number }

// Five-point Gauss–Legendre quadrature samples strictly inside each span.
// At a wire corner D1 can report the tangent of the neighbouring edge.
function integral(speed: (u: number) => number, a: number, b: number) {
  const mid = (a + b) / 2, half = (b - a) / 2
  const pair = (x: number) => speed(mid - half * x) + speed(mid + half * x)
  return half * (0.5688888888888889 * speed(mid)
    + 0.4786286704993665 * pair(0.5384693101056831)
    + 0.2369268850561891 * pair(0.906179845938664))
}

/** Locate the baseline centre of each glyph in sketch coordinates. */
export function textFrames(ctx: KernelContext, path: Edge | Wire, plane: Plane, position: number, offsets: number[]) {
  if (!Number.isFinite(position) || position < 0 || position > 1) throw new RangeError('Text position_on_path must lie in [0, 1]')
  const { oc, replicad: r } = ctx
  const handles: { delete(): void }[] = []
  const own = <T extends { delete(): void }>(value: T): T => { handles.push(value); return value }
  try {
    const transform = own(new r.Transformation().coordSystemChange('reference', plane))
    const flat = own(r.cast(transform.transform(path.wrapped)))
    if (!(flat instanceof r.Edge || flat instanceof r.Wire)) throw new TypeError('Expected an edge or wire')
    const wire = flat instanceof r.Edge ? own(r.assembleWire([flat])) : flat
    const [min, max] = own(wire.boundingBox).bounds
    if (Math.max(Math.abs(min[2]), Math.abs(max[2])) > 1e-6) throw new Error('Text path must lie in the sketch plane')

    // The WASM build exposes CompCurve.D1 but not GCPnts_AbscissaPoint.
    // Wire parameters count edges, and even a single Bezier need not have
    // constant speed. Build a length table once for the entire string.
    const curve = own(new oc.BRepAdaptor_CompCurve(wire.wrapped, false))
    const point = own(new oc.gp_Pnt()), tangent = own(new oc.gp_Vec())
    const speed = (u: number) => {
      curve.D1(u, point, tangent)
      return Math.hypot(tangent.X(), tangent.Y())
    }
    const spans: Span[] = []
    let length = 0
    const subdivide = (a: number, b: number, estimate: number, depth: number) => {
      const m = (a + b) / 2, left = integral(speed, a, m), right = integral(speed, m, b)
      const size = left + right
      if (depth < 12 && Math.abs(size - estimate) > 1e-10 * Math.max(1, size)) {
        subdivide(a, m, left, depth + 1)
        subdivide(m, b, right, depth + 1)
      } else {
        spans.push({ a, b, start: length, end: length + size })
        length += size
      }
    }
    const continuity = oc.GeomAbs_Shape.GeomAbs_C1
    const count = curve.NbIntervals(continuity)
    const knots = own(new oc.NCollection_Array1_double(1, count + 1))
    curve.Intervals(knots, continuity)
    for (let i = 1; i <= count; i++) {
      const a = knots.Value(i), b = knots.Value(i + 1)
      subdivide(a, b, integral(speed, a, b), 0)
    }
    if (!Number.isFinite(length) || length <= 1e-9) throw new Error('Text path must have positive length')
    const closed = wire.isClosed
    return offsets.map(offset => {
      let distance = position * length + offset
      if (closed) distance = ((distance % length) + length) % length
      else if (distance < -1e-8 || distance > length + 1e-8) throw new RangeError('Text glyph centre falls outside the open path')

      // Choose the outgoing tangent at an interior joint.
      let lo = 0, hi = spans.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (spans[mid]!.end <= distance + 1e-10) lo = mid + 1
        else hi = mid
      }
      const { a, b, start, end } = spans[lo]!
      let u = a
      if (distance >= end) u = b
      else if (distance > start + 1e-10) {
        let left = a, right = b
        for (let i = 0; i < 42; i++) {
          u = (left + right) / 2
          const delta = integral(speed, a, u) - (distance - start)
          if (Math.abs(delta) < 1e-10) break
          if (delta < 0) left = u
          else right = u
        }
      }
      const scale = speed(u)
      if (!(scale > 1e-12)) throw new Error('Text path has no tangent at a glyph centre')
      return { x: point.X(), y: point.Y(), tx: tangent.X() / scale, ty: tangent.Y() / scale }
    })
  } finally {
    for (const handle of handles.reverse()) handle.delete()
  }
}
