import type { Edge } from 'replicad'
import type { KernelContext } from './types'

type Point = [number, number, number]
export type DxfVertex = { point: Point; bulge: number }

/** b = tan(sweep / 4). Construct the circle directly: fitting three nearly
 * collinear points loses radius accuracy on shallow arcs. The sign chooses
 * the axis, so the sweep can pass a semicircle in either direction. */
function bulgeArc({ oc, replicad: r }: KernelContext, a: Point, dx: number, dy: number, b: number) {
  const offset = (1 / b - b) / 4
  const center: Point = [a[0] + dx / 2 - dy * offset, a[1] + dy / 2 + dx * offset, a[2]]
  const radius = Math.hypot(dx, dy) * Math.abs(1 / b + b) / 4
  const [keep, release] = r.localGC()
  try {
    const ax = keep(r.makeAx2(center, [0, 0, Math.sign(b)], [a[0] - center[0], a[1] - center[1], 0]))
    const circle = keep(new oc.gp_Circ(ax, radius))
    const builder = keep(new oc.BRepBuilderAPI_MakeEdge(circle, 0, 4 * Math.atan(Math.abs(b))))
    return new r.Edge(builder.Edge())
  } finally { release() }
}

export function legacyWire(context: KernelContext, vertices: DxfVertex[], flags: number, normal: Point) {
  const r = context.replicad
  if (vertices.length < 2) throw new Error('DXF polyline has fewer than two vertices')
  const edges: Edge[] = []
  const closed = !!(flags & 1) && (vertices.length > 2 || vertices.some(v => v.bulge))
  for (let i = 0; i < vertices.length - (closed ? 0 : 1); i++) {
    const { point: a, bulge } = vertices[i]
    const b = vertices[(i + 1) % vertices.length].point
    const dx = b[0] - a[0], dy = b[1] - a[1]
    if (!dx && !dy && a[2] === b[2]) {
      if (bulge) throw new Error('DXF bulge requires distinct endpoints')
      continue // Some closed polylines repeat the first point explicitly.
    }
    if (!bulge) {
      edges.push(r.makeLine(a, b))
      continue
    }
    if (flags & (8 | 16 | 64) || normal[0] || normal[1] || normal[2] <= 0 || a[2] !== b[2]) {
      throw new Error('DXF bulges require a 2D POLYLINE parallel to XY with a +Z normal')
    }
    edges.push(bulgeArc(context, a, dx, dy, bulge))
  }
  if (!edges.length) throw new Error('DXF polyline has no distinct vertices')
  return r.assembleWire(edges)
}

/** Only emit native ARC/CIRCLE for true horizontal circles. In particular
 * the importer builds an equal-radius ellipse for a DXF ARC. */
export function circularEntity(context: KernelContext, edge: Edge, layer: string) {
  const type = edge.geomType
  if (type !== 'CIRCLE' && type !== 'ELLIPSE') return
  const [keep, release] = context.replicad.localGC()
  try {
    const curve = keep(new context.oc.BRepAdaptor_Curve(edge.wrapped))
    const circle = keep(type === 'CIRCLE' ? curve.Circle() : curve.Ellipse())
    const center = keep(circle.Location()), axis = keep(circle.Axis()), normal = keep(axis.Direction())
    if (type === 'ELLIPSE' && circle.MajorRadius() !== circle.MinorRadius()) return
    if (Math.hypot(normal.X(), normal.Y()) > 1e-12) return
    const radius = type === 'CIRCLE' ? circle.Radius() : circle.MajorRadius()
    const groups = [8, layer, 10, center.X(), 20, center.Y(), 30, center.Z(), 40, radius]
    if (edge.isClosed) return [0, 'CIRCLE', ...groups]

    // DXF arcs sweep counterclockwise around +Z. Swap endpoints for
    // a negative axis instead of drawing the complementary arc.
    const angle = (point: Point) => {
      const degrees = Math.atan2(point[1] - center.Y(), point[0] - center.X()) * 180 / Math.PI
      return (degrees + 360) % 360
    }
    const from = angle(edge.startPoint.toTuple()), to = angle(edge.endPoint.toTuple())
    return normal.Z() < 0
      ? [0, 'ARC', ...groups, 50, to, 51, from]
      : [0, 'ARC', ...groups, 50, from, 51, to]
  } finally { release() }
}
