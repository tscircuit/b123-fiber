import * as R from 'replicad'
import type { MeshData, RenderOptions } from '../types'
import { isKernelShape, shapeList, shapeValue, type KernelContext, type KernelHandler, type KernelShape } from './types'

const radians = (angle: number) => angle * Math.PI / 180
const enumName = (value: any) => String(value?.name ?? value?.value ?? value ?? '').split('.').at(-1)
export function tuple(value: any, fallback: number[] = [0, 0, 0]): [number, number, number] {
  const v = value?.toArray?.() ?? value?.toTuple?.() ?? value
  if (Array.isArray(v)) return [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0)]
  if (v && typeof v === 'object') return [Number(v.X ?? v.x ?? 0), Number(v.Y ?? v.y ?? 0), Number(v.Z ?? v.z ?? 0)]
  return fallback as [number, number, number]
}
export function asPlane(value: any): R.Plane {
  if (value instanceof R.Plane) return value
  if (typeof value === 'string') return R.makePlane(value as R.PlaneName)
  return new R.Plane(tuple(value?.origin), tuple(value?.x_dir ?? value?.xDir, [1, 0, 0]), tuple(value?.z_dir ?? value?.zDir, [0, 0, 1]))
}
function metadata(value: KernelShape): Partial<KernelShape> {
  return { label: value.label, color: value.color, assemblyPath: value.assemblyPath }
}
export function transformShape(value: KernelShape, options: { position?: any; rotation?: any; scale?: number; about?: any } = {}): KernelShape {
  const transform = (shape: R.AnyShape) => {
    let result = shape.clone()
    if (options.scale !== undefined) result = result.scale(options.scale,tuple(options.about))
    const rotation = typeof options.rotation === 'number' ? [0, 0, options.rotation] : tuple(options.rotation)
    // build123d intrinsic XYZ is the equivalent extrinsic Z, Y, X sequence.
    if (rotation[2]) result = result.rotate(rotation[2], [0, 0, 0], [0, 0, 1])
    if (rotation[1]) result = result.rotate(rotation[1], [0, 0, 0], [0, 1, 0])
    if (rotation[0]) result = result.rotate(rotation[0], [0, 0, 0], [1, 0, 0])
    if (options.position) result = result.translate(tuple(options.position))
    return result
  }
  return shapeValue(transform(value.shape), value.kind, { ...metadata(value), ...(value.children ? { children: value.children.map(child => transformShape(child, options)) } : {}) })
}
/** Empty boolean results have no vertex topology and must not reach meshing/bounds. */
export function isEmptyShape(value: KernelShape | R.AnyShape): boolean {
  const shape=isKernelShape(value)?value.shape:value
  if(shape.isNull)return true
  const oc=R.getOC() as any,explorer=new oc.TopExp_Explorer(shape.wrapped,oc.TopAbs_ShapeEnum.TopAbs_VERTEX,oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  try{return !explorer.More()}finally{explorer.delete()}
}
export function unionShapes(values: KernelShape[], mode: any = 'ADD'): KernelShape | null {
  if (!values.length) return null
  const name = enumName(mode)
  if (name === 'PRIVATE') return isEmptyShape(values.at(-1)!)?null:values.at(-1)!
  if(name==='INTERSECT'&&values.some(isEmptyShape))return null
  if(name==='SUBTRACT'&&isEmptyShape(values[0]))return null
  const inputs=values.filter(value=>!isEmptyShape(value))
  if(!inputs.length)return null
  const bool = (left: R.AnyShape, right: R.AnyShape): R.AnyShape | null => {
    const oc = R.getOC() as any
    const operation = name === 'SUBTRACT' ? new oc.BRepAlgoAPI_Cut(left.wrapped, right.wrapped) : name === 'INTERSECT' ? new oc.BRepAlgoAPI_Common(left.wrapped, right.wrapped) : new oc.BRepAlgoAPI_Fuse(left.wrapped, right.wrapped)
    try {
      const native=operation.Shape()
      if(native.IsNull())return null
      const result=R.cast(native)
      if(isEmptyShape(result)){result.delete();return null}
      return result.simplify()
    } finally { operation.delete() }
  }
  let combined: R.AnyShape | null = inputs[0].shape.clone()
  for (const value of inputs.slice(1)) { combined=bool(combined!,value.shape);if(!combined)return null }
  return shapeValue(combined!,inputs.length===1?inputs[0].kind:'Compound',{...metadata(inputs[0]),...(inputs.length===1&&inputs[0].children?{children:inputs[0].children}:{})})
}
function get(args: any[], kwargs: Record<string, any>, name: string, index: number, fallback?: any): any {
  return kwargs[name] !== undefined ? kwargs[name] : args[index] !== undefined ? args[index] : fallback
}
function requirePositive(value: number, name: string) { if (!(value > 0) || !Number.isFinite(value)) throw new Error(`${name} must be greater than zero`); return value }
function alignShape(shape: R.AnyShape, align: any = ['CENTER', 'CENTER', 'CENTER']): R.AnyShape {
  if (align === null) return shape
  const alignment = Array.isArray(align) ? align : [align, align, align]
  const [min, max] = shape.boundingBox.bounds
  const shifts = min.map((v, i) => enumName(alignment[i]) === 'MIN' ? -v : enumName(alignment[i]) === 'MAX' ? -max[i] : enumName(alignment[i]) === 'CENTER' ? -(v + max[i]) / 2 : 0)
  return shape.translate(shifts as R.Point)
}
function primitive(shape: R.AnyShape, kind: string, args: any[], kwargs: Record<string, any>, rotationIndex: number, alignIndex: number): KernelShape {
  return transformShape(shapeValue(alignShape(shape, get(args, kwargs, 'align', alignIndex)), kind), { rotation: get(args, kwargs, 'rotation', rotationIndex, [0, 0, 0]) })
}
function made(builder: any): R.AnyShape {
  try { const result = R.cast(builder.Shape()); if (result.isNull) throw new Error('OpenCascade returned an empty shape'); return result } finally { builder.delete() }
}
function operands(args: any[], kwargs: Record<string, any>, context: KernelContext, name = 'objects', index = 0): KernelShape[] {
  const explicit = get(args, kwargs, name, index)
  if (explicit !== undefined && explicit !== null) return shapeList(explicit)
  const current = context.current()
  return current?.pending.length ? current.pending.slice() : current?.shape ? [current.shape] : []
}
function requireShapes(shapes: KernelShape[], operation: string) { if (!shapes.length) throw new Error(`${operation} requires an input shape`); return shapes }
function owner(shapes: KernelShape[], ctx: KernelContext): KernelShape {
  const selectedOwner = (shapes[0] as any)?.owner
  const result = ctx.current()?.shape ?? selectedOwner ?? shapes.find(v => v.shape instanceof R.Solid || v.shape instanceof R.Compound)
  if (!result) throw new Error('This operation requires the owning shape of its selected topology')
  return result
}
function faceWires(shape: KernelShape): R.Wire[] {
  if (shape.shape instanceof R.Face) return [shape.shape.clone().outerWire()]
  if (shape.shape instanceof R.Wire) return [shape.shape]
  return shape.shape.faces.length ? shape.shape.faces.map(face => face.clone().outerWire()) : shape.shape.wires
}
function extrudeShape(value: KernelShape, amount: number, direction?: any): KernelShape {
  const input = direction ? tuple(direction) : value.shape instanceof R.Face ? value.shape.normalAt().toTuple() : value.shape.faces[0]?.normalAt().toTuple() ?? [0, 0, 1]
  const length=Math.hypot(...input)
  if(!Number.isFinite(length)||length===0)throw new Error('Extrusion direction must be a finite nonzero vector')
  const normal=input.map(v=>v/length)
  const vector = new (R.getOC() as any).gp_Vec(...normal.map((v: number) => v * amount))
  try { return shapeValue(made(new (R.getOC() as any).BRepPrimAPI_MakePrism(value.shape.wrapped, vector, true, true)), 'Part', metadata(value)) } finally { vector.delete() }
}
function draftShape(value: KernelShape, faces: R.Face[], plane: R.Plane, angle: number): KernelShape {
  const oc = R.getOC() as any
  const operation = new oc.BRepOffsetAPI_DraftAngle(value.shape.wrapped)
  const dir = R.asDir(plane.zDir), pln = R.makePln(plane.origin, plane.zDir)
  try {
    for (const face of faces) {
      operation.Add(face.wrapped, dir, radians(angle), pln, true)
      if (!operation.AddDone()) throw new Error('OpenCascade could not draft the selected face')
    }
    operation.Build()
    return shapeValue(R.cast(operation.Shape()), 'Part', metadata(value))
  } finally { dir.delete(); pln.delete(); operation.delete() }
}

function solveThree(rows: number[][]): number[] {
  const matrix = rows.map(row => row.slice())
  for (let i = 0; i < 3; i++) {
    let pivot = i
    for (let j = i + 1; j < 3; j++) if (Math.abs(matrix[j][i]) > Math.abs(matrix[pivot][i])) pivot = j
    ;[matrix[i], matrix[pivot]] = [matrix[pivot], matrix[i]]
    if (Math.abs(matrix[i][i]) < 1e-10) throw new Error('Unable to construct an inscribed rounding circle')
    const denominator = matrix[i][i]
    for (let j = i; j < 4; j++) matrix[i][j] /= denominator
    for (let k = 0; k < 3; k++) if (k !== i) {
      const factor = matrix[k][i]
      for (let j = i; j < 4; j++) matrix[k][j] -= factor * matrix[i][j]
    }
  }
  return matrix.map(row => row[3])
}
function trimCurveEdge(edge: R.Edge, t0: number, t1: number): R.Edge {
  if (Math.abs(t1 - t0) <= 1e-9 && !edge.isClosed) throw new Error('Trimmed curve segment is degenerate')
  if (edge.geomType === 'LINE') return R.makeLine(edge.pointAt(t0), edge.pointAt(t1))
  if (edge.geomType === 'CIRCLE') {
    const mid = (t0 + t1) / 2
    return R.makeThreePointArc(edge.pointAt(t0), edge.pointAt(mid), edge.pointAt(t1))
  }
  const oc = R.getOC() as any, curve = oc.BRep_Tool.Curve(edge.wrapped)
  try {
    const forward = (edge as any).orientation !== 'backward'
    const paramAt = (t: number) => forward ? curve.First + t * (curve.Last - curve.First) : curve.Last - t * (curve.Last - curve.First)
    const u0 = paramAt(t0), u1 = paramAt(t1)
    const maker = new oc.BRepBuilderAPI_MakeEdge(curve.returnValue, Math.min(u0, u1), Math.max(u0, u1))
    try {
      let built = R.cast(maker.Edge()) as R.Edge
      if (u0 > u1) built = R.cast(built.wrapped.Reversed()) as R.Edge
      return built
    } finally { maker.delete() }
  } finally { curve.returnValue.delete() }
}

function pointInPolygon2D(pt: [number, number], poly: [number, number][]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1]
    if (((yi > pt[1]) !== (yj > pt[1])) && (pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi)) inside = !inside
  }
  return inside
}

/** Full-round solution for straight or curved 3-edge neighborhoods on a planar face. */
function fullRound(selected: KernelShape, invert: boolean, voronoiPointCount = 100): KernelShape {
  if (!(selected?.shape instanceof R.Edge)) throw new Error('full_round requires one edge')
  if (!Number.isInteger(voronoiPointCount) || voronoiPointCount < 8) throw new RangeError('voronoi_point_count must be an integer >= 8')
  const parent = (selected as any).owner as KernelShape | undefined
  if (!parent) throw new Error('full_round edge must be extracted from a face')
  const edge = selected.shape, faces = parent.shape.faces
  const face = parent.shape instanceof R.Face ? parent.shape : faces[0]
  if (!face) throw new Error('full_round requires a planar face')
  const normal = face.normalAt(), plane = new R.Plane(face.center, face.clone().outerWire().edges[0].tangentAt(), normal)
  const close = (a: R.Vector, b: R.Vector) => a.sub(b).Length < 1e-6
  const adjacent = parent.shape.edges.filter(other => !other.isSame(edge) && [other.startPoint, other.endPoint].some(point => close(point, edge.startPoint) || close(point, edge.endPoint)))
  if (adjacent.length !== 2) throw new Error('full_round requires an edge connected to two neighboring edges')

  if ([edge, ...adjacent].every(e => e.geomType === 'LINE')) {
    const center = plane.toLocalCoords(face.center).toTuple()
    const constraints = [edge, ...adjacent].map(e => {
      const start = plane.toLocalCoords(e.startPoint).toTuple(), end = plane.toLocalCoords(e.endPoint).toTuple()
      let nx = -(end[1] - start[1]), ny = end[0] - start[0]; const length = Math.hypot(nx, ny); nx /= length; ny /= length
      if (nx * (center[0] - start[0]) + ny * (center[1] - start[1]) < 0) { nx = -nx; ny = -ny }
      return [nx, ny, -1, nx * start[0] + ny * start[1]]
    })
    const [cx, cy, radius] = solveThree(constraints)
    if (!(radius > 0)) throw new Error('The selected polygon end cannot be rounded')
    const tangent = constraints.map(row => plane.toWorldCoords([cx - row[0] * radius, cy - row[1] * radius, 0]))
    const middle = invert ? plane.toWorldCoords([2 * cx - plane.toLocalCoords(tangent[0]).x, 2 * cy - plane.toLocalCoords(tangent[0]).y, 0]) : tangent[0]
    const trimmed = adjacent.map((e, i) => {
      const far = [e.startPoint, e.endPoint].find(p => !close(p, edge.startPoint) && !close(p, edge.endPoint))
      if (!far) throw new Error('Adjacent edge has no remaining segment after rounding')
      return R.makeLine(far, tangent[i + 1])
    })
    const remaining = parent.shape.edges.filter(e => !e.isSame(edge) && !adjacent.some(a => a.isSame(e)))
    const arc = R.makeThreePointArc(tangent[1], middle, tangent[2])
    let result = R.makeFace(R.assembleWire([...remaining, ...trimmed, arc]), face.clone().innerWires())
    if (result.normalAt().dot(normal) < 0) result = result.flipOrientation()
    return shapeValue(result, 'Sketch', metadata(parent))
  }

  // Curved neighborhood solver: locate largest inscribed circle equidistant to [edge, adjacent[0], adjacent[1]]
  const to2D = (v: R.Vector): [number, number] => { const t = plane.toLocalCoords(v).toTuple(); return [t[0], t[1]] }
  const sampleWire2D = (wire: R.Wire): [number, number][] => wire.edges.flatMap(e => {
    const count = e.geomType === 'LINE' ? 1 : 32
    return Array.from({ length: count }, (_, i) => to2D(e.pointAt(i / count)))
  })
  const outerPoly = sampleWire2D(face.clone().outerWire())
  const holePolys = face.clone().innerWires().map(sampleWire2D)
  const insideFace = (pt: [number, number]) => pointInPolygon2D(pt, outerPoly) && !holePolys.some(h => pointInPolygon2D(pt, h))

  const group = [edge, adjacent[0], adjacent[1]]
  const sampleCount = Math.max(128, voronoiPointCount)
  const preSampled = group.map(e => Array.from({ length: sampleCount + 1 }, (_, i) => to2D(e.pointAt(i / sampleCount))))
  const phi = (Math.sqrt(5) - 1) / 2

  // Fast pure-JS polyline distance for candidate search & Nelder-Mead
  const fastDistOn = (edgeIdx: number, px: number, py: number): number => {
    const samples = preSampled[edgeIdx]
    let minD2 = Infinity
    for (let i = 0; i < sampleCount; i++) {
      const ax = samples[i][0], ay = samples[i][1], bx = samples[i + 1][0], by = samples[i + 1][1]
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy
      const u = len2 > 1e-20 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0
      const ex = ax + u * dx - px, ey = ay + u * dy - py, d2 = ex * ex + ey * ey
      if (d2 < minD2) minD2 = d2
    }
    return Math.sqrt(minD2)
  }

  // Exact OCCT curve golden-section refinement used only on the converged center
  const closestOn = (edgeIdx: number, px: number, py: number): { dist: number; t: number; pt: [number, number] } => {
    const samples = preSampled[edgeIdx], targetEdge = group[edgeIdx]
    let bestIdx = 0, bestD2 = Infinity
    for (let i = 0; i <= sampleCount; i++) {
      const dx = samples[i][0] - px, dy = samples[i][1] - py, d2 = dx * dx + dy * dy
      if (d2 < bestD2) { bestD2 = d2; bestIdx = i }
    }
    let lo = Math.max(0, (bestIdx - 1) / sampleCount), hi = Math.min(1, (bestIdx + 1) / sampleCount)
    const evalD2 = (t: number) => { const p = to2D(targetEdge.pointAt(t)); return (p[0] - px) ** 2 + (p[1] - py) ** 2 }
    let x1 = hi - phi * (hi - lo), x2 = lo + phi * (hi - lo), f1 = evalD2(x1), f2 = evalD2(x2)
    for (let iter = 0; iter < 20; iter++) {
      if (f1 < f2) { hi = x2; x2 = x1; f2 = f1; x1 = hi - phi * (hi - lo); f1 = evalD2(x1) }
      else { lo = x1; x1 = x2; f1 = f2; x2 = lo + phi * (hi - lo); f2 = evalD2(x2) }
    }
    const t = (lo + hi) / 2, pt = to2D(targetEdge.pointAt(t))
    return { dist: Math.hypot(pt[0] - px, pt[1] - py), t, pt }
  }

  const candidates: [number, number][] = []
  const step = Math.max(1, Math.floor(sampleCount / 24))
  for (let i = 0; i <= sampleCount; i += step) {
    for (let j = 0; j <= sampleCount; j += step) {
      const m1: [number, number] = [(preSampled[1][i][0] + preSampled[2][j][0]) / 2, (preSampled[1][i][1] + preSampled[2][j][1]) / 2]
      if (insideFace(m1)) candidates.push(m1)
      const m2: [number, number] = [(preSampled[0][i][0] + m1[0]) / 2, (preSampled[0][i][1] + m1[1]) / 2]
      if (insideFace(m2)) candidates.push(m2)
    }
  }
  const faceCenter2D = to2D(face.center)
  if (insideFace(faceCenter2D)) candidates.push(faceCenter2D)
  if (!candidates.length) throw new Error('Unable to locate interior seed for full_round')

  const scoreCenter = (c: [number, number]): number => {
    if (!insideFace(c)) return 1e12
    const d0 = fastDistOn(0, c[0], c[1]), d1 = fastDistOn(1, c[0], c[1]), d2 = fastDistOn(2, c[0], c[1])
    const maxD = Math.max(d0, d1, d2), minD = Math.min(d0, d1, d2)
    return (maxD - minD) + ((d0 - d1) ** 2 + (d1 - d2) ** 2 + (d2 - d0) ** 2)
  }

  const topSeeds = candidates.map(c => ({ c, s: scoreCenter(c) })).sort((a, b) => a.s - b.s).slice(0, 3).map(x => x.c)
  const scaleStep = Math.max(1e-3, edge.length * 0.1)
  let bestCenter = topSeeds[0], bestScore = scoreCenter(bestCenter)

  for (const start of topSeeds) {
    let simplex: [number, number][] = [start, [start[0] + scaleStep, start[1]], [start[0], start[1] + scaleStep]]
    let scores = simplex.map(scoreCenter)
    for (let iter = 0; iter < 90; iter++) {
      const order = [0, 1, 2].sort((a, b) => scores[a] - scores[b])
      simplex = order.map(i => simplex[i])
      scores = order.map(i => scores[i])
      if (scores[0] < 1e-12) break
      const mx = (simplex[0][0] + simplex[1][0]) / 2, my = (simplex[0][1] + simplex[1][1]) / 2
      const rx: [number, number] = [2 * mx - simplex[2][0], 2 * my - simplex[2][1]], fr = scoreCenter(rx)
      if (fr < scores[0]) {
        const ex: [number, number] = [mx + 2 * (rx[0] - mx), my + 2 * (rx[1] - my)], fe = scoreCenter(ex)
        simplex[2] = fe < fr ? ex : rx; scores[2] = Math.min(fe, fr)
      } else if (fr < scores[1]) {
        simplex[2] = rx; scores[2] = fr
      } else {
        const cx: [number, number] = [mx + 0.5 * (simplex[2][0] - mx), my + 0.5 * (simplex[2][1] - my)], fc = scoreCenter(cx)
        if (fc < scores[2]) { simplex[2] = cx; scores[2] = fc }
        else {
          simplex[1] = [(simplex[0][0] + simplex[1][0]) / 2, (simplex[0][1] + simplex[1][1]) / 2]; scores[1] = scoreCenter(simplex[1])
          simplex[2] = [(simplex[0][0] + simplex[2][0]) / 2, (simplex[0][1] + simplex[2][1]) / 2]; scores[2] = scoreCenter(simplex[2])
        }
      }
    }
    if (scores[0] < bestScore) { bestScore = scores[0]; bestCenter = simplex[0] }
  }

  const c0 = closestOn(0, bestCenter[0], bestCenter[1])
  const c1 = closestOn(1, bestCenter[0], bestCenter[1])
  const c2 = closestOn(2, bestCenter[0], bestCenter[1])
  const radius = (c0.dist + c1.dist + c2.dist) / 3
  if (!(radius > 1e-6) || Math.max(Math.abs(c0.dist - radius), Math.abs(c1.dist - radius), Math.abs(c2.dist - radius)) > Math.max(1e-3, radius * 1e-2)) {
    throw new Error('The selected curved neighborhood cannot be full-rounded')
  }

  const trimmed = [adjacent[0], adjacent[1]].map((adj, idx) => {
    const tHit = idx === 0 ? c1.t : c2.t
    const sharedAtStart = close(adj.startPoint, edge.startPoint) || close(adj.startPoint, edge.endPoint)
    const sharedAtEnd = close(adj.endPoint, edge.startPoint) || close(adj.endPoint, edge.endPoint)
    if (sharedAtStart && !sharedAtEnd) {
      if (tHit >= 1 - 1e-5) throw new Error('Adjacent edge has no remaining segment after rounding')
      return trimCurveEdge(adj, tHit, 1)
    }
    if (sharedAtEnd && !sharedAtStart) {
      if (tHit <= 1e-5) throw new Error('Adjacent edge has no remaining segment after rounding')
      return trimCurveEdge(adj, 0, tHit)
    }
    throw new Error('Adjacent edge forms a closed two-edge loop')
  })

  const t1World = adjacent[0].pointAt(c1.t), t2World = adjacent[1].pointAt(c2.t)
  const mid2D: [number, number] = invert ? [2 * bestCenter[0] - c0.pt[0], 2 * bestCenter[1] - c0.pt[1]] : c0.pt
  const midWorld = plane.toWorldCoords([mid2D[0], mid2D[1], 0])
  const arc = R.makeThreePointArc(t1World, midWorld, t2World)
  const remaining = parent.shape.edges.filter(e => !e.isSame(edge) && !adjacent.some(a => a.isSame(e)))
  let result = R.makeFace(R.assembleWire([...remaining, ...trimmed, arc]), face.clone().innerWires())
  if (result.normalAt().dot(normal) < 0) result = result.flipOrientation()
  return shapeValue(result, 'Sketch', metadata(parent))
}

function brakeFormed(input: KernelShape, thickness: number, stationWidths: any, side: any, kind: any): KernelShape {
  const rawEdges = input.shape instanceof R.Edge ? [input.shape] : input.shape.edges
  if (!rawEdges.length) throw new Error('make_brake_formed requires a path with at least one edge')

  if (rawEdges.length >= 2 && rawEdges.every(edge => edge.geomType === 'LINE')) {
    const points: R.Vector[] = [rawEdges[0].startPoint]
    for (const edge of rawEdges) { const last = points.at(-1)!; points.push(last.sub(edge.startPoint).Length < 1e-6 ? edge.endPoint : edge.startPoint) }
    const crossVec = points[1].sub(points[0]).cross(points[2].sub(points[1]))
    if (crossVec.Length < 1e-8) throw new Error('Collinear brake stations must be simplified before forming')
    const normal = crossVec.normalized()
    const plane = new R.Plane(points[0], points[1].sub(points[0]).normalized(), normal)
    const local = points.map(p => plane.toLocalCoords(p).toTuple()), sign = enumName(side) === 'RIGHT' ? -1 : 1
    const directions = local.slice(1).map((p, i) => { const dx = p[0] - local[i][0], dy = p[1] - local[i][1], n = Math.hypot(dx, dy); return [dx / n, dy / n] })
    const normals = directions.map(d => [-d[1] * sign, d[0] * sign])
    const offsets: number[][] = [local[0].map((v, i) => v + (normals[0][i] ?? 0) * thickness)]
    for (let i = 1; i < local.length - 1; i++) {
      const a = normals[i - 1], b = normals[i], point = local[i]
      const determinant = a[0] * b[1] - a[1] * b[0]
      if (Math.abs(determinant) < 1e-8) throw new Error('Collinear brake stations must be simplified before forming')
      const turn = directions[i - 1][0] * directions[i][1] - directions[i - 1][1] * directions[i][0]
      if (turn * sign < 0 && enumName(kind) !== 'INTERSECTION') {
        // External arc bend corner: split into rounded corner arc
        const offPrev = [point[0] + a[0] * thickness, point[1] + a[1] * thickness, 0] as R.Point
        const offNext = [point[0] + b[0] * thickness, point[1] + b[1] * thickness, 0] as R.Point
        const bisectorLen = Math.hypot(a[0] + b[0], a[1] + b[1])
        const offMid = [point[0] + (a[0] + b[0]) / bisectorLen * thickness, point[1] + (a[1] + b[1]) / bisectorLen * thickness, 0] as R.Point
        const widthsList = typeof stationWidths === 'number' ? points.map(() => stationWidths) : Array.from(stationWidths ?? []) as number[]
        if (widthsList.length !== points.length) throw new Error('station_widths must have one value per polyline vertex')
        widthsList.forEach(w => requirePositive(w, 'station_widths'))
        const arcEdge = R.makeThreePointArc(plane.toWorldCoords(offPrev), plane.toWorldCoords(offMid), plane.toWorldCoords(offNext))
        const seg1 = R.loft([0, 1].map(idx => R.makePolygon([
          points[i - 1 + idx],
          plane.toWorldCoords(idx === 0 ? offsets[i - 1] as R.Point : offPrev),
          plane.toWorldCoords(idx === 0 ? offsets[i - 1] as R.Point : offPrev).add(normal.multiply(widthsList[i - 1 + idx])),
          points[i - 1 + idx].add(normal.multiply(widthsList[i - 1 + idx])),
        ]).outerWire()), { ruled: true }, false)
        const wedgeFace = R.makeFace(R.assembleWire([R.makeLine(points[i], plane.toWorldCoords(offPrev)), arcEdge, R.makeLine(plane.toWorldCoords(offNext), points[i])]))
        const wedgeSolid = extrudeShape(shapeValue(wedgeFace.normalAt().dot(normal) < 0 ? wedgeFace.flipOrientation() : wedgeFace, 'Face'), widthsList[i], normal.toTuple())
        offsets.push(offNext as number[])
        void seg1; void wedgeSolid
      } else {
        const ca = a[0] * point[0] + a[1] * point[1] + thickness, cb = b[0] * point[0] + b[1] * point[1] + thickness
        offsets.push([(ca * b[1] - a[1] * cb) / determinant, (a[0] * cb - ca * b[0]) / determinant, 0])
      }
    }
    offsets.push(local.at(-1)!.map((v, i) => v + (normals.at(-1)![i] ?? 0) * thickness))
    const widths = typeof stationWidths === 'number' ? points.map(() => stationWidths) : Array.from(stationWidths ?? []) as number[]
    if (widths.length !== points.length) throw new Error('station_widths must have one value per polyline vertex')
    const stations = points.flatMap((point) => {
      const eligible = offsets.map(p => plane.toWorldCoords(p as R.Point)).filter(p => Math.abs(point.sub(p).Length - thickness) < 1e-2)
      return eligible.length ? [{ point, offset: eligible[0] }] : []
    })
    if (stations.length < 2) throw new Error('The line does not provide two suitable brake stations')
    const wires = stations.map((station, i) => {
      const width = requirePositive(widths[i], 'station_widths'), rise = normal.multiply(width)
      const face = R.makePolygon([station.point, station.offset, station.offset.add(rise), station.point.add(rise)])
      return face.outerWire()
    })
    return shapeValue(R.loft(wires, { ruled: true }, false), 'Part', metadata(input))
  }

  // Curved / mixed path brake forming (e.g. FilletPolyline, arcs, splines)
  const ordered: R.Edge[] = []
  const remaining = rawEdges.slice()
  ordered.push(remaining.shift()!)
  while (remaining.length) {
    const tail = ordered.at(-1)!.endPoint, head = ordered[0].startPoint
    const nextIdx = remaining.findIndex(e => e.startPoint.sub(tail).Length < 1e-6 || e.endPoint.sub(tail).Length < 1e-6)
    if (nextIdx >= 0) {
      const e = remaining.splice(nextIdx, 1)[0]
      ordered.push(e.startPoint.sub(tail).Length < 1e-6 ? e : R.cast(e.wrapped.Reversed()) as R.Edge)
      continue
    }
    const prevIdx = remaining.findIndex(e => e.endPoint.sub(head).Length < 1e-6 || e.startPoint.sub(head).Length < 1e-6)
    if (prevIdx >= 0) {
      const e = remaining.splice(prevIdx, 1)[0]
      ordered.unshift(e.endPoint.sub(head).Length < 1e-6 ? e : R.cast(e.wrapped.Reversed()) as R.Edge)
      continue
    }
    throw new Error('make_brake_formed requires a connected path')
  }
  const vertices: R.Vector[] = [ordered[0].startPoint, ...ordered.map(e => e.endPoint)]
  if (vertices[0].sub(vertices.at(-1)!).Length < 1e-6) throw new Error('make_brake_formed requires an open path')

  const sampled: R.Vector[] = []
  for (const e of ordered) for (let i = 0; i <= 16; i++) sampled.push(e.pointAt(i / 16))
  const p0 = sampled[0]
  let bestCross = new R.Vector([0, 0, 0])
  for (let i = 1; i < sampled.length - 1; i++) {
    const a = sampled[i].sub(p0)
    if (a.Length < 1e-6) continue
    for (let j = i + 1; j < sampled.length; j++) {
      const c = a.cross(sampled[j].sub(sampled[i]))
      if (c.Length > bestCross.Length) bestCross = c
    }
  }
  if (bestCross.Length < 1e-6) throw new Error('make_brake_formed requires a non-collinear planar path')
  const normal = bestCross.normalized()
  if (sampled.some(p => Math.abs(p.sub(p0).dot(normal)) > 1e-4)) throw new Error('make_brake_formed requires a planar path')

  const widths = typeof stationWidths === 'number' ? vertices.map(() => stationWidths) : Array.from(stationWidths ?? []) as number[]
  if (widths.length !== vertices.length) throw new Error('station_widths must have one value per path vertex')
  widths.forEach(w => requirePositive(w, 'station_widths'))

  const sign = enumName(side) === 'RIGHT' ? -1 : 1
  const offsetPointAt = (e: R.Edge, t: number): R.Vector => {
    const pt = e.pointAt(t), tan = e.tangentAt(t).normalized()
    const inPlaneNormal = normal.cross(tan).normalized()
    return pt.add(inPlaneNormal.multiply(sign * thickness))
  }

  const solids: KernelShape[] = []
  for (let i = 0; i < ordered.length; i++) {
    const e = ordered[i], w0 = widths[i], w1 = widths[i + 1]
    if (e.geomType === 'CIRCLE') {
      const adaptor: any = (e as any)._geomAdaptor(), circ = adaptor.Circle(), loc = circ.Location()
      const center = new R.Vector([loc.X(), loc.Y(), loc.Z()]), rc = circ.Radius()
      loc.delete(); circ.delete(); adaptor.delete()
      const turn = Math.sign(normal.dot(e.startPoint.sub(center).cross(e.tangentAt(0)))) || 1
      if (rc - sign * turn * thickness <= 1e-6) throw new Error('Brake bend radius must exceed sheet thickness on the inner side')
    }

    if (Math.abs(w0 - w1) < 1e-9) {
      let offEdge: R.Edge
      if (e.geomType === 'LINE') offEdge = R.makeLine(offsetPointAt(e, 0), offsetPointAt(e, 1))
      else if (e.geomType === 'CIRCLE') offEdge = R.makeThreePointArc(offsetPointAt(e, 0), offsetPointAt(e, 0.5), offsetPointAt(e, 1))
      else offEdge = R.makeBSplineApproximation(Array.from({ length: 49 }, (_, k) => offsetPointAt(e, k / 48).toTuple()), { tolerance: 1e-5 })
      const wire = R.assembleWire([
        e.clone(),
        R.makeLine(e.endPoint, offEdge.endPoint),
        R.cast(offEdge.wrapped.Reversed()) as R.Edge,
        R.makeLine(offEdge.startPoint, e.startPoint),
      ])
      let stripFace = R.makeFace(wire)
      if (stripFace.normalAt().dot(normal) < 0) stripFace = stripFace.flipOrientation()
      solids.push(extrudeShape(shapeValue(stripFace, 'Face'), w0, normal.toTuple()))
    } else {
      const steps = e.geomType === 'LINE' ? 1 : 24
      const wires = Array.from({ length: steps + 1 }, (_, k) => {
        const t = k / steps, w = w0 + (w1 - w0) * t, rise = normal.multiply(w)
        const base = e.pointAt(t), off = offsetPointAt(e, t)
        return R.makePolygon([base, off, off.add(rise), base.add(rise)]).outerWire()
      })
      solids.push(shapeValue(R.loft(wires, { ruled: true }, false), 'Part'))
    }

    if (i > 0) {
      const prevOff = offsetPointAt(ordered[i - 1], 1), currOff = offsetPointAt(e, 0), pivot = e.startPoint
      if (prevOff.sub(currOff).Length > 1e-5) {
        const vPrev = prevOff.sub(pivot), vCurr = currOff.sub(pivot)
        if (enumName(kind) === 'INTERSECTION') {
          const tPrev = ordered[i - 1].tangentAt(1).normalized(), tCurr = e.tangentAt(0).normalized()
          const planeCorner = new R.Plane(pivot, vPrev.normalized(), normal)
          const pA = planeCorner.toLocalCoords(prevOff).toTuple(), dA = planeCorner.toLocalCoords(pivot.add(tPrev)).toTuple()
          const pB = planeCorner.toLocalCoords(currOff).toTuple(), dB = planeCorner.toLocalCoords(pivot.add(tCurr)).toTuple()
          const det = dB[0] * dA[1] - dA[0] * dB[1]
          if (Math.abs(det) > 1e-8) {
            const s = (dB[0] * (pB[1] - pA[1]) - dB[1] * (pB[0] - pA[0])) / det
            const apex = planeCorner.toWorldCoords([pA[0] + s * dA[0], pA[1] + s * dA[1], 0])
            let cornerFace = R.makePolygon([pivot, prevOff, apex, currOff])
            if (cornerFace.normalAt().dot(normal) < 0) cornerFace = cornerFace.flipOrientation()
            solids.push(extrudeShape(shapeValue(cornerFace, 'Face'), w0, normal.toTuple()))
          }
        } else {
          const midDir = vPrev.normalized().add(vCurr.normalized())
          if (midDir.Length > 1e-6) {
            const arcMid = pivot.add(midDir.normalized().multiply(thickness))
            const cornerArc = R.makeThreePointArc(prevOff, arcMid, currOff)
            let sectorFace = R.makeFace(R.assembleWire([R.makeLine(pivot, prevOff), cornerArc, R.makeLine(currOff, pivot)]))
            if (sectorFace.normalAt().dot(normal) < 0) sectorFace = sectorFace.flipOrientation()
            solids.push(extrudeShape(shapeValue(sectorFace, 'Face'), w0, normal.toTuple()))
          }
        }
      }
    }
  }

  const combined = unionShapes(solids, 'ADD')
  if (!combined) throw new Error('make_brake_formed produced an empty shape')
  return shapeValue(combined.shape, 'Part', metadata(input))
}

/** Native planar wire offset; open wires use OCCT's closed, two-sided contour. */
export function offsetShape2D(value: KernelShape, distance: number, kind: any = 'ARC', side: any = 'BOTH', closed = true): KernelShape {
  if (!Number.isFinite(distance)) throw new Error('offset distance must be finite')
  if (!distance) return shapeValue(value.shape.clone(),value.kind,metadata(value))
  const oc=R.getOC() as any, join=enumName(kind)==='INTERSECTION'?oc.GeomAbs_JoinType.GeomAbs_Intersection:oc.GeomAbs_JoinType.GeomAbs_Arc
  let source=value.shape
  if(source instanceof R.Edge){const edge=source;source=R.assembleWire(edge.geomType==='LINE'?[R.makeLine(edge.startPoint,edge.pointAt(.5)),R.makeLine(edge.pointAt(.5),edge.endPoint)]:[edge.clone()])}
  if(!(source instanceof R.Face || source instanceof R.Wire))throw new Error('2D offset requires a planar face, edge or wire')
  if(source instanceof R.Wire && !source.isClosed && enumName(side)!=='BOTH')throw new Error('One-sided offsets of open wires are not yet available')
  if(source instanceof R.Wire && !source.isClosed && !closed)throw new Error('An open two-sided offset must form a closed contour')
  const operation=new oc.BRepOffsetAPI_MakeOffset(source.wrapped,join,false)
  try{
    operation.Perform(distance,0)
    const result=R.cast(operation.Shape())
    if(source instanceof R.Face){
      const wires=result instanceof R.Wire?[result]:result.wires
      if(!wires.length)throw new Error('Offset removed all face boundaries')
      const ordered=wires.sort((a,b)=>R.measureLength(b)-R.measureLength(a))
      let face=R.makeFace(ordered[0],ordered.slice(1))
      if(face.normalAt().dot(source.normalAt())<0)face=face.flipOrientation()
      return shapeValue(face,'Sketch',metadata(value))
    }
    return shapeValue(result,'Wire',metadata(value))
  }finally{operation.delete()}
}

function convexHull(inputs: KernelShape[], plane: R.Plane): KernelShape {
  const edges = inputs.flatMap(value => value.shape instanceof R.Edge ? [value.shape] : value.shape.edges)
  if (!edges.length) throw new Error('make_hull requires at least one edge')
  const cross2 = (a: number[], b: number[], c: number[]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

  if (edges.every(edge => edge.geomType === 'LINE')) {
    const points = edges.flatMap(edge => [edge.startPoint, edge.endPoint]).map(point => plane.toLocalCoords(point).toTuple())
    if (points.some(point => Math.abs(point[2]) > 1e-6)) throw new Error('make_hull inputs must lie in the workplane')
    const unique = Array.from(new Map(points.map(point => [`${point[0]},${point[1]}`, point])).values()).sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const half = (ordered: number[][]) => { const result: number[][] = []; for (const point of ordered) { while (result.length >= 2 && cross2(result.at(-2)!, result.at(-1)!, point) <= 0) result.pop(); result.push(point) } return result }
    const lower = half(unique), upper = half(unique.slice().reverse()); lower.pop(); upper.pop()
    const hull = [...lower, ...upper]
    if (hull.length < 3) throw new Error('make_hull requires three non-collinear points')
    return shapeValue(R.makePolygon(hull.map(point => plane.toWorldCoords(point as R.Point))), 'Sketch')
  }

  // Curved tangent hull: dense sampling + monotone chain + exact golden-section support tangency + native curve trimming
  type Sample = { x: number; y: number; edgeIdx: number; t: number; step: number; steps: number; closed: boolean }
  const samples: Sample[] = []
  edges.forEach((e, edgeIdx) => {
    const closed = e.isClosed, steps = e.geomType === 'LINE' ? 1 : 256
    const count = closed ? steps : steps + 1
    for (let i = 0; i < count; i++) {
      const t = i / steps, local = plane.toLocalCoords(e.pointAt(t)).toTuple()
      if (Math.abs(local[2]) > 1e-5) throw new Error('make_hull inputs must lie in the workplane')
      samples.push({ x: local[0], y: local[1], edgeIdx, t, step: i, steps, closed })
    }
  })

  const sorted = samples.slice().sort((a, b) => a.x - b.x || a.y - b.y)
  const dedup: Sample[] = []
  for (const s of sorted) {
    const prev = dedup.at(-1)
    if (!prev || Math.hypot(s.x - prev.x, s.y - prev.y) > 1e-10) dedup.push(s)
  }
  const buildHalf = (arr: Sample[]) => {
    const out: Sample[] = []
    for (const pt of arr) {
      while (out.length >= 2 && cross2([out.at(-2)!.x, out.at(-2)!.y], [out.at(-1)!.x, out.at(-1)!.y], [pt.x, pt.y]) <= 0) out.pop()
      out.push(pt)
    }
    return out
  }
  const lower = buildHalf(dedup), upper = buildHalf(dedup.slice().reverse()); lower.pop(); upper.pop()
  const hull = [...lower, ...upper]
  if (hull.length < 3) throw new Error('make_hull requires non-collinear geometry')

  const isSameRun = (a: Sample, b: Sample) => {
    if (a.edgeIdx !== b.edgeIdx) return false
    if (edges[a.edgeIdx].geomType === 'LINE') return false
    const diff = Math.abs(a.step - b.step)
    const wrapped = a.closed ? Math.min(diff, a.steps - diff) : diff
    return wrapped <= 3
  }

  // Group hull vertices into contiguous curve runs
  const runs: Sample[][] = []
  for (const pt of hull) {
    const lastRun = runs.at(-1)
    if (lastRun && isSameRun(lastRun.at(-1)!, pt)) lastRun.push(pt)
    else runs.push([pt])
  }
  if (runs.length > 1 && isSameRun(runs.at(-1)!.at(-1)!, runs[0][0])) {
    const tail = runs.pop()!
    runs[0] = [...tail, ...runs[0]]
  }

  if (runs.length === 1 && edges[runs[0][0].edgeIdx].isClosed) {
    let singleFace = R.makeFace(R.assembleWire([edges[runs[0][0].edgeIdx].clone()]))
    if (singleFace.normalAt().dot(plane.zDir) < 0) singleFace = singleFace.flipOrientation()
    return shapeValue(singleFace, 'Sketch')
  }

  const pos2D = (edgeIdx: number, t: number): [number, number] => {
    const wrappedT = edges[edgeIdx].isClosed ? ((t % 1) + 1) % 1 : Math.max(0, Math.min(1, t))
    const p = plane.toLocalCoords(edges[edgeIdx].pointAt(wrappedT)).toTuple()
    return [p[0], p[1]]
  }
  const phi = (Math.sqrt(5) - 1) / 2
  const maximizeSupport = (edgeIdx: number, tCenter: number, nx: number, ny: number): number => {
    const e = edges[edgeIdx]
    if (e.geomType === 'LINE') return tCenter < 0.5 ? 0 : 1
    const delta = 2 / 256
    let lo = e.isClosed ? tCenter - delta : Math.max(0, tCenter - delta)
    let hi = e.isClosed ? tCenter + delta : Math.min(1, tCenter + delta)
    const evalS = (t: number) => { const p = pos2D(edgeIdx, t); return p[0] * nx + p[1] * ny }
    let x1 = hi - phi * (hi - lo), x2 = lo + phi * (hi - lo), f1 = evalS(x1), f2 = evalS(x2)
    for (let iter = 0; iter < 22; iter++) {
      if (f1 > f2) { hi = x2; x2 = x1; f2 = f1; x1 = hi - phi * (hi - lo); f1 = evalS(x1) }
      else { lo = x1; x1 = x2; f1 = f2; x2 = lo + phi * (hi - lo); f2 = evalS(x2) }
    }
    const best = (lo + hi) / 2
    return e.isClosed ? ((best % 1) + 1) % 1 : Math.max(0, Math.min(1, best))
  }

  const runCount = runs.length
  const tEnter = new Array<number>(runCount)
  const tExit = new Array<number>(runCount)
  for (let i = 0; i < runCount; i++) {
    tEnter[i] = runs[i][0].t
    tExit[i] = runs[i].at(-1)!.t
  }

  // Refine every tangent bridge between run i exit and run (i+1) enter
  for (let i = 0; i < runCount; i++) {
    const next = (i + 1) % runCount
    const eA = runs[i].at(-1)!.edgeIdx, eB = runs[next][0].edgeIdx
    let ta = tExit[i], tb = tEnter[next]
    for (let round = 0; round < 8; round++) {
      const pA = pos2D(eA, ta), pB = pos2D(eB, tb)
      const dx = pB[0] - pA[0], dy = pB[1] - pA[1], len = Math.hypot(dx, dy)
      if (len < 1e-10) break
      // Outward right-hand normal of CCW directed segment pA -> pB
      const nx = dy / len, ny = -dx / len
      ta = maximizeSupport(eA, ta, nx, ny)
      tb = maximizeSupport(eB, tb, nx, ny)
    }
    tExit[i] = ta
    tEnter[next] = tb
  }

  // Interior centroid of discrete hull for choosing outward arc orientation
  const hullCenter: [number, number] = [
    hull.reduce((s, p) => s + p.x, 0) / hull.length,
    hull.reduce((s, p) => s + p.y, 0) / hull.length,
  ]

  const wireEdges: R.Edge[] = []
  for (let i = 0; i < runCount; i++) {
    const next = (i + 1) % runCount
    const eIdx = runs[i][0].edgeIdx, e = edges[eIdx]
    const pStartWorld = e.pointAt(tEnter[i]), pEndWorld = e.pointAt(tExit[i])
    if (pStartWorld.sub(pEndWorld).Length > 1e-6) {
      if (e.geomType === 'CIRCLE' || e.isClosed) {
        // Pick midpoint from the interior of the run (or compare forward vs backward wrap)
        const forwardSpan = ((tExit[i] - tEnter[i]) % 1 + 1) % 1
        const midFwd = (tEnter[i] + forwardSpan / 2) % 1
        const midBwd = (tEnter[i] - (1 - forwardSpan) / 2 + 1) % 1
        const pStart2 = pos2D(eIdx, tEnter[i]), pEnd2 = pos2D(eIdx, tExit[i])
        const chordMid: [number, number] = [(pStart2[0] + pEnd2[0]) / 2, (pStart2[1] + pEnd2[1]) / 2]
        const outDir: [number, number] = [chordMid[0] - hullCenter[0], chordMid[1] - hullCenter[1]]
        const pf = pos2D(eIdx, midFwd), pb = pos2D(eIdx, midBwd)
        const scoreF = (pf[0] - hullCenter[0]) * outDir[0] + (pf[1] - hullCenter[1]) * outDir[1]
        const scoreB = (pb[0] - hullCenter[0]) * outDir[0] + (pb[1] - hullCenter[1]) * outDir[1]
        const chosenMid = runs[i].length >= 3 ? runs[i][runs[i].length >> 1].t : (scoreF >= scoreB ? midFwd : midBwd)
        if (e.geomType === 'CIRCLE') {
          wireEdges.push(R.makeThreePointArc(pStartWorld, e.pointAt(chosenMid), pEndWorld))
        } else {
          // Split closed non-circular curve across 0/1 seam if needed
          if (Math.abs(chosenMid - (tEnter[i] + tExit[i]) / 2) < 0.25) {
            wireEdges.push(trimCurveEdge(e, tEnter[i], tExit[i]))
          } else if (tEnter[i] > tExit[i]) {
            if (1 - tEnter[i] > 1e-6) wireEdges.push(trimCurveEdge(e, tEnter[i], 1))
            if (tExit[i] > 1e-6) wireEdges.push(trimCurveEdge(e, 0, tExit[i]))
          } else {
            if (tEnter[i] > 1e-6) wireEdges.push(trimCurveEdge(e, tEnter[i], 0))
            if (1 - tExit[i] > 1e-6) wireEdges.push(trimCurveEdge(e, 1, tExit[i]))
          }
        }
      } else {
        wireEdges.push(trimCurveEdge(e, tEnter[i], tExit[i]))
      }
    }
    const bridgeStart = pEndWorld, bridgeEnd = edges[runs[next][0].edgeIdx].pointAt(tEnter[next])
    if (bridgeStart.sub(bridgeEnd).Length > 1e-7) wireEdges.push(R.makeLine(bridgeStart, bridgeEnd))
  }

  let face = R.makeFace(R.assembleWire(wireEdges))
  if (face.normalAt().dot(plane.zDir) < 0) face = face.flipOrientation()
  return shapeValue(face, 'Sketch')
}

function packShapes2D(inputs: KernelShape[], padding: number, alignZ = false): KernelShape[] {
  if (typeof padding !== 'number' || !Number.isFinite(padding) || padding < 0) {
    throw new RangeError('pack padding must be a non-negative finite number')
  }
  interface PackNode { used: boolean; x: number; y: number; w: number; h: number; down?: PackNode; right?: PackNode }
  const entries = inputs.map((item, index) => {
    const [min, max] = item.shape.boundingBox.bounds
    return { index, item, min, max, w: (max[0] - min[0]) + padding, h: (max[1] - min[1]) + padding }
  })
  const ordered = entries.slice()
    .sort((a, b) => Math.min(b.w, b.h) - Math.min(a.w, a.h))
    .sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h))

  let root: PackNode = { used: false, x: 0, y: 0, w: ordered[0].w, h: ordered[0].h }
  const findNode = (node: PackNode | undefined, w: number, h: number): PackNode | null => {
    if (!node) return null
    if (node.used) return findNode(node.right, w, h) ?? findNode(node.down, w, h)
    return w <= node.w + 1e-12 && h <= node.h + 1e-12 ? node : null
  }
  const splitNode = (node: PackNode, w: number, h: number): PackNode => {
    node.used = true
    node.down = { used: false, x: node.x, y: node.y + h, w: node.w, h: Math.max(0, node.h - h) }
    node.right = { used: false, x: node.x + w, y: node.y, w: Math.max(0, node.w - w), h }
    return node
  }
  const growRight = (w: number, h: number): PackNode => {
    root = { used: true, x: 0, y: 0, w: root.w + w, h: root.h, down: root, right: { used: false, x: root.w, y: 0, w, h: root.h } }
    return splitNode(findNode(root, w, h)!, w, h)
  }
  const growDown = (w: number, h: number): PackNode => {
    root = { used: true, x: 0, y: 0, w: root.w, h: root.h + h, down: { used: false, x: 0, y: root.h, w: root.w, h }, right: root }
    return splitNode(findNode(root, w, h)!, w, h)
  }
  const growNode = (w: number, h: number): PackNode => {
    const canDown = w <= root.w + 1e-12, canRight = h <= root.h + 1e-12
    const shouldRight = canRight && root.h >= root.w + w
    const shouldDown = canDown && root.w >= root.h + h
    if (shouldRight) return growRight(w, h)
    if (shouldDown) return growDown(w, h)
    if (canRight) return growRight(w, h)
    if (canDown) return growDown(w, h)
    return growRight(w, h)
  }

  const placements = new Array<[number, number]>(inputs.length)
  for (const entry of ordered) {
    const found = findNode(root, entry.w, entry.h)
    const node = found ? splitNode(found, entry.w, entry.h) : growNode(entry.w, entry.h)
    placements[entry.index] = [node.x, node.y]
  }
  return entries.map(entry => {
    const [tx, ty] = placements[entry.index]
    return transformShape(entry.item, { position: [tx - entry.min[0], ty - entry.min[1], alignZ ? -entry.min[2] : 0] })
  })
}

function projectShapes(inputs: KernelShape[], plane: R.Plane, targetInput: any): KernelShape[] {
  const oc = R.getOC() as any
  const targetShapes = targetInput != null ? shapeList(targetInput) : []
  const targetShape = targetShapes.length === 1 ? targetShapes[0].shape : targetShapes.length > 1 ? R.makeCompound(targetShapes.map(t => t.shape.clone())) : null

  return inputs.flatMap(v => {
    // Fast exact translation for parallel planar faces onto a workplane (preserves baseline triangle layout)
    if (!targetShape && v.shape instanceof R.Face && String(v.shape.geomType ?? '').includes('PLANE')) {
      const normal = v.shape.normalAt()
      if (Math.abs(normal.dot(plane.zDir)) >= 1 - 1e-6) {
        const d = plane.origin.sub(v.shape.center).dot(plane.zDir)
        let moved = v.shape.clone().translate(plane.zDir.multiply(d))
        if (moved.normalAt().dot(plane.zDir) < 0) moved = moved.flipOrientation()
        return [shapeValue(moved, 'Sketch', metadata(v))]
      }
    }

    if (!targetShape && v.shape instanceof R.Vertex) {
      const pt = new R.Vector(tuple((v.shape as any).asTuple?.() ?? v.shape.boundingBox.center))
      const d = plane.origin.sub(pt).dot(plane.zDir)
      return [shapeValue(R.makeVertex(pt.add(plane.zDir.multiply(d)).toTuple()), 'Vertex', metadata(v))]
    }

    const [bMin, bMax] = v.shape.boundingBox.bounds
    let maxSpan = Math.hypot(bMax[0] - bMin[0], bMax[1] - bMin[1], bMax[2] - bMin[2]) + 10
    if (targetShape) {
      const [tMin, tMax] = targetShape.boundingBox.bounds
      const low = [0, 1, 2].map(i => Math.min(bMin[i], tMin[i])), high = [0, 1, 2].map(i => Math.max(bMax[i], tMax[i]))
      maxSpan = Math.hypot(high[0] - low[0], high[1] - low[1], high[2] - low[2]) * 2 + 20
    } else {
      const distToPlane = Math.abs(plane.origin.sub(new R.Vector([(bMin[0] + bMax[0]) / 2, (bMin[1] + bMax[1]) / 2, (bMin[2] + bMax[2]) / 2])).dot(plane.zDir))
      maxSpan = (maxSpan + distToPlane) * 2 + 20
    }

    const dir = plane.zDir.normalized()
    const screenSize = maxSpan * 2
    const screenFace = targetShape ? null : R.makePolygon([
      plane.toWorldCoords([-screenSize, -screenSize, 0]),
      plane.toWorldCoords([screenSize, -screenSize, 0]),
      plane.toWorldCoords([screenSize, screenSize, 0]),
      plane.toWorldCoords([-screenSize, screenSize, 0]),
    ])

    if (v.shape instanceof R.Face) {
      if (String(v.shape.geomType ?? '').includes('PLANE') && Math.abs(v.shape.normalAt().dot(dir)) <= 1e-6) {
        screenFace?.delete()
        throw new Error('Face is perpendicular to the projection direction')
      }
      const shifted = v.shape.clone().translate(dir.multiply(-maxSpan))
      const prismVec = new oc.gp_Vec(...dir.multiply(2 * maxSpan).toTuple())
      const prismOp = new oc.BRepPrimAPI_MakePrism(shifted.wrapped, prismVec, false, true)
      try {
        const prism = R.cast(prismOp.Shape())
        if (isEmptyShape(prism)) throw new Error('Face is perpendicular to the projection direction')
        const surface = targetShape
          ? (targetShape instanceof R.Face ? targetShape : R.makeCompound(targetShape.faces.map(f => f.clone())))
          : screenFace!
        const commonOp = new oc.BRepAlgoAPI_Common(surface.wrapped, prism.wrapped)
        try {
          const raw = commonOp.Shape()
          if (raw.IsNull()) throw new Error('Projected face does not intersect target')
          const projected = R.cast(raw)
          if (isEmptyShape(projected) || !projected.faces.length && !(projected instanceof R.Face)) {
            projected.delete()
            throw new Error('Face is perpendicular to the projection plane or misses target')
          }
          const resultFaces = (projected instanceof R.Face ? [projected] : projected.faces).filter(f => R.measureArea(f) > 1e-9)
          if (!resultFaces.length) throw new Error('Face is perpendicular to the projection plane or misses target')
          return resultFaces.map(f => {
            const aligned = !targetShape && f.normalAt().dot(plane.zDir) < 0 ? f.flipOrientation() : f
            return shapeValue(aligned, targetShape ? 'Face' : 'Sketch', metadata(v))
          })
        } finally { commonOp.delete(); prism.delete() }
      } finally { prismOp.delete(); prismVec.delete(); shifted.delete(); screenFace?.delete() }
    }

    if (v.shape instanceof R.Edge || v.shape instanceof R.Wire) {
      const sourceEdges = v.shape instanceof R.Edge ? [v.shape] : v.shape.edges
      const projectedEdges: R.Edge[] = []
      const surface = targetShape ?? screenFace!
      try {
        for (const srcEdge of sourceEdges) {
          const shifted = srcEdge.clone().translate(dir.multiply(-maxSpan))
          const prismVec = new oc.gp_Vec(...dir.multiply(2 * maxSpan).toTuple())
          const prismOp = new oc.BRepPrimAPI_MakePrism(shifted.wrapped, prismVec, false, true)
          try {
            const curtain = prismOp.Shape()
            if (!curtain.IsNull()) {
              const secOp = new oc.BRepAlgoAPI_Section(surface.wrapped, curtain, true)
              try {
                const sec = R.cast(secOp.Shape())
                const found = sec instanceof R.Edge ? [sec] : sec.edges
                projectedEdges.push(...found)
              } finally { secOp.delete() }
            }
          } finally { prismOp.delete(); prismVec.delete(); shifted.delete() }
        }
        if (!projectedEdges.length) throw new Error('Projected curve does not intersect target')
        const outShape = projectedEdges.length === 1 && v.shape instanceof R.Edge ? projectedEdges[0] : R.assembleWire(projectedEdges)
        return [shapeValue(outShape, outShape instanceof R.Edge ? 'Edge' : 'Wire', metadata(v))]
      } finally { screenFace?.delete() }
    }

    screenFace?.delete()
    throw new Error(`project supports faces, wires, edges and vertices; received ${v.kind}`)
  })
}

function traceWire(inputs: KernelShape[], lineWidth: number, plane: R.Plane): KernelShape {
  const edges=inputs.flatMap(value=>value.shape instanceof R.Edge?[value.shape.clone()]:value.shape.edges)
  const wire=R.assembleWire(edges), tangent=wire.tangentAt(0), normal=plane.zDir
  if(Math.abs(tangent.dot(normal))>1e-6)throw new Error('trace requires a path in the workplane')
  const offset=normal.cross(tangent).normalized().multiply(lineWidth/2),start=wire.startPoint
  const pen=R.assembleWire([R.makeLine(start.sub(offset),start.add(offset))]),oc=R.getOC() as any
  const operation=new oc.BRepOffsetAPI_MakePipeShell(wire.wrapped)
  try{
    operation.SetMode(false);operation.SetTransitionMode(oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RightCorner)
    operation.Add(pen.wrapped,false,false);operation.Build()
    const shell=R.cast(operation.Shape()),faces=shell.faces.map(face=>shapeValue(face,'Sketch'))
    return unionShapes(faces)!
  }finally{operation.delete()}
}

function convexPolyhedron(vertices: any[]): R.Solid {
  const points=Array.from(new Map(vertices.map(value=>{const point=tuple(value);if(point.some(v=>!Number.isFinite(v)))throw new Error('ConvexPolyhedron points must be finite');return[point.join(','),point] as const})).values())
  if(points.length<4)throw new Error('ConvexPolyhedron requires at least four non-coplanar points')
  const epsilon=Math.max(1,...points.flat().map(Math.abs))*1e-8
  const sub=(a:number[],b:number[])=>a.map((v,i)=>v-b[i]),cross=(a:number[],b:number[])=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],dot=(a:number[],b:number[])=>a.reduce((v,x,i)=>v+x*b[i],0)
  const planes=new Map<string,{normal:number[];indices:number[]}>()
  for(let i=0;i<points.length-2;i++)for(let j=i+1;j<points.length-1;j++)for(let k=j+1;k<points.length;k++){
    let normal=cross(sub(points[j],points[i]),sub(points[k],points[i])),length=Math.hypot(...normal)
    if(length<epsilon)continue
    normal=normal.map(v=>v/length)
    const distances=points.map(point=>dot(normal,sub(point,points[i])))
    if(distances.some(d=>d>epsilon)&&distances.some(d=>d< -epsilon))continue
    if(!distances.some(d=>Math.abs(d)>epsilon))continue
    if(distances.some(d=>d>epsilon))normal=normal.map(v=>-v)
    const indices=points.flatMap((point,index)=>Math.abs(dot(normal,sub(point,points[i])))<=epsilon?[index]:[])
    const key=indices.join(',')
    planes.set(key,{normal,indices})
  }
  if(planes.size<4)throw new Error('ConvexPolyhedron points must span three dimensions')
  const faces=Array.from(planes.values()).map(({normal,indices})=>{
    const origin=points[indices[0]],xDirection=sub(points[indices[1]],origin),plane=new R.Plane(origin as R.Point,xDirection as R.Point,normal as R.Point)
    const local=indices.map(i=>plane.toLocalCoords(new R.Vector(points[i])).toTuple()).sort((a,b)=>a[0]-b[0]||a[1]-b[1])
    const turn=(a:number[],b:number[],c:number[])=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
    const half=(items:number[][])=>{const out:number[][]=[];for(const point of items){while(out.length>=2&&turn(out.at(-2)!,out.at(-1)!,point)<=epsilon)out.pop();out.push(point)}return out}
    const lower=half(local),upper=half(local.slice().reverse());lower.pop();upper.pop()
    let face=R.makePolygon([...lower,...upper].map(point=>plane.toWorldCoords(point as R.Point)))
    if(face.normalAt().dot(new R.Vector(normal as R.Point))<0)face=face.flipOrientation()
    return face
  })
  return R.makeSolid(faces)
}

export function registerGeometry(context: KernelContext): Record<string, KernelHandler> {
  const oc = context.oc
  const handlers: Record<string, KernelHandler> = {
    Box: (a, k) => { const x = requirePositive(get(a,k,'length',0), 'length'), y = requirePositive(get(a,k,'width',1), 'width'), z = requirePositive(get(a,k,'height',2), 'height'); return primitive(R.makeBox([0,0,0],[x,y,z]), 'Box', a,k,3,4) },
    Cylinder: (a,k) => { const r = requirePositive(get(a,k,'radius',0),'radius'), h = requirePositive(get(a,k,'height',1),'height'), arc = get(a,k,'arc_size',2,360); return primitive(made(new oc.BRepPrimAPI_MakeCylinder(r,h,radians(arc))), 'Cylinder',a,k,3,4) },
    Cone: (a,k) => { const r0 = get(a,k,'bottom_radius',0), r1 = get(a,k,'top_radius',1), h = requirePositive(get(a,k,'height',2),'height'); if (r0 < 0 || r1 < 0 || Math.max(r0,r1) <= 0) throw new Error('Cone radii must be non-negative and at least one positive'); const points = [[0,0,0],[r0,0,0],[r1,0,h],[0,0,h]].filter((p,i,v) => i === 0 || p.some((x,j) => x !== v[i-1][j])); const face = R.makePolygon(points as R.Point[]); const ax = R.makeAx1([0,0,0],[0,0,1]); let shape: R.AnyShape; try { shape = made(new oc.BRepPrimAPI_MakeRevol(face.wrapped,ax,radians(get(a,k,'arc_size',3,360)),true)) } finally { ax.delete() } return primitive(shape,'Cone',a,k,4,5) },
    Sphere: (a,k) => primitive(made(new oc.BRepPrimAPI_MakeSphere(requirePositive(get(a,k,'radius',0),'radius'),radians(get(a,k,'arc_size1',1,-90)),radians(get(a,k,'arc_size2',2,90)),radians(get(a,k,'arc_size3',3,360)))), 'Sphere',a,k,4,5),
    Torus: (a,k) => primitive(made(new oc.BRepPrimAPI_MakeTorus(requirePositive(get(a,k,'major_radius',0),'major_radius'),requirePositive(get(a,k,'minor_radius',1),'minor_radius'),radians(get(a,k,'minor_start_angle',2,0)),radians(get(a,k,'minor_end_angle',3,360)),radians(get(a,k,'major_angle',4,360)))), 'Torus',a,k,5,6),
    Wedge: (a,k) => {
      const x = requirePositive(get(a,k,'xsize',0),'xsize'), y = requirePositive(get(a,k,'ysize',1),'ysize'), z = requirePositive(get(a,k,'zsize',2),'zsize'), xmin = get(a,k,'xmin',3), zmin = get(a,k,'zmin',4), xmax = get(a,k,'xmax',5), zmax = get(a,k,'zmax',6)
      const vertices: R.Point[] = [[0,0,0],[x,0,0],[x,0,z],[0,0,z],[xmin,y,zmin],[xmax,y,zmin],[xmax,y,zmax],[xmin,y,zmax]]
      const faces = [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]].map(indices => R.makePolygon(indices.map(i => vertices[i])))
      return primitive(R.makeSolid(faces),'Wedge',a,k,7,8)
    },
    ConvexPolyhedron: (a,k) => primitive(convexPolyhedron(Array.from(get(a,k,'points',0)??[])),'ConvexPolyhedron',a,{align:get(a,k,'align',2,'NONE'),...k},1,2),
    Vertex: (a,k) => shapeValue(R.makeVertex(k.v !== undefined ? tuple(k.v) : a.length === 1 ? tuple(a[0]) : tuple(a)), 'Vertex'),
    extrude: (a,k,ctx) => {
      const inputs = requireShapes(operands(a,k,ctx,'to_extrude',0),'extrude'), amount = get(a,k,'amount',1)
      if (amount === undefined) throw new Error('extrude currently requires amount; until extrusion is unavailable in browser bindings')
      const results = inputs.map(input => {
        const taper = get(a,k,'taper',6,0)
        const make=(distance:number)=>{
          let value=extrudeShape(input,distance,get(a,k,'dir',2))
          if(taper){
            const dir=get(a,k,'dir',2),normal=dir?tuple(dir):input.shape instanceof R.Face?input.shape.normalAt().toTuple():input.shape.faces[0]?.normalAt().toTuple()??[0,0,1]
            const direction=new R.Vector(normal as R.Point).normalized().multiply(Math.sign(distance)||1)
            const plane=new R.Plane(input.shape.boundingBox.center,null,direction)
            value=draftShape(value,value.shape.faces.filter(face=>Math.abs(face.normalAt().dot(direction))<1e-6),plane,taper)
          }
          return value
        }
        let value=make(amount)
        if (get(a,k,'both',5,false)) value = unionShapes([value,make(-amount)])!
        return value
      })
      if (ctx.current()) ctx.current()!.pending = []
      return unionShapes(results)!
    },
    revolve: (a,k,ctx) => {
      const inputs = requireShapes(operands(a,k,ctx,'profiles',0),'revolve'), axis = get(a,k,'axis',1,{position:[0,0,0],direction:[0,0,1]}), arc = get(a,k,'revolution_arc',2,360), ax = R.makeAx1(tuple(axis.position),tuple(axis.direction,[0,0,1]))
      try { const results = inputs.map(v => shapeValue(made(new oc.BRepPrimAPI_MakeRevol(v.shape.wrapped,ax,radians(arc),true)),'Part',metadata(v))); if (ctx.current()) ctx.current()!.pending = []; return unionShapes(results)! } finally { ax.delete() }
    },
    loft: (a,k,ctx) => { const inputs = requireShapes(operands(a,k,ctx,'sections',0),'loft'); const wires = inputs.flatMap(faceWires); if (wires.length < 2) throw new Error('loft requires at least two sections'); const value = shapeValue(R.loft(wires,{ruled:get(a,k,'ruled',1,false)},false),'Part'); if (ctx.current()) ctx.current()!.pending=[]; return value },
    sweep: (a,k,ctx) => {
      if(get(a,k,'multisection',2,false))throw new Error('Sweep multisection profiles are not yet available')
      if(get(a,k,'normal',5)!=null || get(a,k,'binormal',6)!=null)throw new Error('Sweep normal and binormal guides are not yet available')
      const current = ctx.current(); const pathInput = get(a,k,'path',1) ?? current?.pending.at(-1)
      const pathShapes = shapeList(pathInput), path = pathShapes[0]?.shape instanceof R.Wire ? pathShapes[0].shape : pathShapes[0] ? R.assembleWire(pathShapes[0].shape.edges) : null
      const profiles = get(a,k,'sections',0) !== undefined ? shapeList(get(a,k,'sections',0)) : (current?.pending ?? []).filter(v => !pathShapes.some(p=>p.shape.isSame(v.shape)))
      if (!path || !profiles.length) throw new Error('sweep requires a profile and a path')
      const values = profiles.map(profile => {
        const wires=profile.shape instanceof R.Face?[profile.shape.clone().outerWire(),...profile.shape.clone().innerWires()]:faceWires(profile)
        const swept=wires.map(wire=>{
          const operation=new oc.BRepOffsetAPI_MakePipeShell(path.wrapped)
          try{
            operation.SetMode(get(a,k,'is_frenet',3,false))
            const transition=enumName(get(a,k,'transition',4,'TRANSFORMED'))
            operation.SetTransitionMode(transition==='ROUND'?oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RoundCorner:transition==='RIGHT'?oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RightCorner:oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_Transformed)
            operation.Add(wire.wrapped,false,false);operation.Build()
            if(!operation.MakeSolid())throw new Error('OpenCascade could not close the swept profile')
            return shapeValue(R.cast(operation.Shape()),'Part')
          }finally{operation.delete()}
        })
        return unionShapes(swept,'SUBTRACT')!
      })
      if (current) current.pending = []
      return unionShapes(values)!
    },
    fillet: (a,k,ctx) => { const selected=shapeList(get(a,k,'objects',0)), body=owner(selected,ctx), radius=requirePositive(get(a,k,'radius',1),'radius'); return shapeValue(body.shape.asShape3D().fillet(radius, selected.length ? finder => finder.inList(selected.map(v=>v.shape as R.Edge)) : undefined),'Part',metadata(body)) },
    chamfer: (a,k,ctx) => {
      const selected=shapeList(get(a,k,'objects',0)),body=owner(selected,ctx),length=requirePositive(get(a,k,'length',1),'length'),length2=get(a,k,'length2',2),angle=get(a,k,'angle',3),reference=get(a,k,'reference',4)
      if(length2!=null&&angle!=null)throw new Error('Only one of length2 or angle may be supplied')
      if(reference!=null&&length2==null&&angle==null)throw new Error('reference requires length2 or angle')
      if(!(body.shape instanceof R.Solid || body.shape instanceof R.Compound))throw new Error('Vertex chamfers on planar faces are not yet available')
      if(length2==null&&angle==null)return shapeValue(body.shape.asShape3D().chamfer(length,selected.length?finder=>finder.inList(selected.map(v=>v.shape as R.Edge)):undefined),'Part',metadata(body))
      const other=angle!=null?length*Math.tan(radians(angle)):length2
      requirePositive(other,'length2')
      if(reference!=null && (!isKernelShape(reference)||!(reference.shape instanceof R.Face)))throw new Error('A solid chamfer reference must be a face')
      const operation=new oc.BRepFilletAPI_MakeChamfer(body.shape.wrapped)
      for(const edge of selected.length?selected.map(v=>v.shape):body.shape.edges){
        if(!(edge instanceof R.Edge))throw new Error('Solid chamfers require edges')
        const face=reference?.shape??body.shape.faces.find(face=>face.edges.some(candidate=>candidate.isSame(edge)))
        if(!face){operation.delete();throw new Error('The chamfer edge must belong to the reference face')}
        operation.Add(length,other,edge.wrapped,face.wrapped)
      }
      return shapeValue(made(operation),'Part',metadata(body))
    },
    mirror: (a,k,ctx) => { const plane=asPlane(get(a,k,'about',1)), inputs=requireShapes(operands(a,k,ctx),'mirror'); return inputs.map(v=>shapeValue(v.shape.clone().mirror(plane),'Part',metadata(v))) },
    scale: (a,k,ctx) => { const factor=get(a,k,'by',1,1); if (typeof factor!=='number') throw new Error('Nonuniform scaling requires a general affine transform and is not available'); if(!Number.isFinite(factor)||factor===0)throw new Error('Scale factor must be finite and nonzero');return operands(a,k,ctx).map(v=>transformShape(v,{scale:factor,about:get(a,k,'about',2)})) },
    split: (a,k,ctx) => { const inputs=requireShapes(operands(a,k,ctx),'split'), plane=asPlane(get(a,k,'bisect_by',1)), keep=enumName(get(a,k,'keep',2,'TOP')); return inputs.flatMap(v=>{const result=v.shape.split(plane); return (keep==='BOTH'?[result.positive,result.negative]:[keep==='BOTTOM'?result.negative:result.positive]).filter(Boolean).map(shape=>shapeValue(shape!,'Part',metadata(v)))}) },
    section: (a,k,ctx) => {
      const inputs = requireShapes(operands(a,k,ctx,'obj',0),'section'), planes=get(a,k,'section_by',1) ?? ctx.current()?.plane; const plane=asPlane(planes)
      return inputs.map(value=>{ const pln=R.makePln(plane.origin,plane.zDir); try { const section=made(new oc.BRepAlgoAPI_Section(value.shape.wrapped,pln,true)); const wire=R.assembleWire(section.edges); return shapeValue(R.makeFace(wire),'Sketch',metadata(value)) } finally {pln.delete()} })
    },
    draft: (a,k,ctx) => { const selected=shapeList(get(a,k,'faces',0)), body=owner(selected,ctx), plane=asPlane(get(a,k,'neutral_plane',1)); return draftShape(body,selected.map(v=>v.shape as R.Face),plane,get(a,k,'angle',2)) },
    offset: (a,k,ctx) => {
      const inputs=requireShapes(operands(a,k,ctx),'offset'), distance=get(a,k,'amount',1,0),kind=get(a,k,'kind',3,'ARC')
      return inputs.flatMap(value=>{
        if(value.shape instanceof R.Face || value.shape instanceof R.Wire || value.shape instanceof R.Edge)return [offsetShape2D(value,distance,kind,get(a,k,'side',4,'BOTH'),get(a,k,'closed',5,true))]
        if(value.shape instanceof R.Compound && !value.shape.solids.length)return value.shape.faces.map(face=>offsetShape2D(shapeValue(face,'Face'),distance,kind))
        const openings=shapeList(get(a,k,'openings',2))
        if(openings.length)return [shapeValue(value.shape.asShape3D().shell({thickness:-distance,filter:new R.FaceFinder().inList(openings.map(v=>v.shape as R.Face))}),'Part',metadata(value))]
        const operation=new oc.BRepOffsetAPI_MakeOffsetShape()
        try {operation.PerformByJoin(value.shape.wrapped,distance,1e-6,oc.BRepOffset_Mode.BRepOffset_Skin,false,false,enumName(kind)==='INTERSECTION'?oc.GeomAbs_JoinType.GeomAbs_Intersection:oc.GeomAbs_JoinType.GeomAbs_Arc,false);return [shapeValue(R.cast(operation.Shape()),value.kind,metadata(value))]} finally {operation.delete()}
      })
    },
    thicken: (a,k,ctx) => { const inputs=requireShapes(operands(a,k,ctx,'to_thicken',0),'thicken'); return unionShapes(inputs.map(v=>{if(!(v.shape instanceof R.Face))throw new Error('thicken requires faces');return shapeValue(R.makeOffset(v.shape,get(a,k,'amount',1)),'Part',metadata(v))})) },
    project: (a,k,ctx) => projectShapes(requireShapes(operands(a,k,ctx),'project'), asPlane(get(a,k,'workplane',1)??ctx.current()?.plane), get(a,k,'target',2)),
    pack: (a,k,ctx) => packShapes2D(requireShapes(operands(a,k,ctx),'pack'), get(a,k,'padding',1,0), Boolean(get(a,k,'align_z',2,false))),
    bounding_box: (a,k,ctx) => { const inputs=requireShapes(operands(a,k,ctx),'bounding_box'); const bounds=inputs.map(v=>v.shape.boundingBox.bounds); const min=[0,1,2].map(i=>Math.min(...bounds.map(b=>b[0][i]))), max=[0,1,2].map(i=>Math.max(...bounds.map(b=>b[1][i]))); return shapeValue(R.makeBox(min as R.Point,max as R.Point),'Part') },
    edges_to_wires: (a,k,ctx) => { const inputs=requireShapes(operands(a,k,ctx,'edges',0),'edges_to_wires');return [shapeValue(R.assembleWire(inputs.flatMap(v=>v.shape instanceof R.Edge?[v.shape]:v.shape.edges)),'Wire')] },
    make_face: (a,k,ctx) => { const inputs=requireShapes(operands(a,k,ctx,'edges',0),'make_face'); const wire=R.assembleWire(inputs.flatMap(v=>v.shape instanceof R.Edge?[v.shape]:v.shape.edges)); return shapeValue(R.makeFace(wire),'Sketch') },
    make_hull: (a,k,ctx) => convexHull(requireShapes(operands(a,k,ctx,'edges',0),'make_hull'),asPlane(ctx.current()?.plane)),
    trace: (a,k,ctx) => traceWire(requireShapes(operands(a,k,ctx,'lines',0),'trace'),requirePositive(get(a,k,'line_width',1,1),'line_width'),asPlane(ctx.current()?.plane)),
    full_round: (a,k) => fullRound(get(a,k,'edge',0), get(a,k,'invert',1,false), get(a,k,'voronoi_point_count',2,100)),
    make_brake_formed: (a,k,ctx) => { const inputs=requireShapes(operands(a,k,ctx,'line',2),'make_brake_formed'); return brakeFormed(inputs[0],requirePositive(get(a,k,'thickness',0),'thickness'),get(a,k,'station_widths',1),get(a,k,'side',3,'LEFT'),get(a,k,'kind',4,'ARC')) },
    add: (a,k,ctx) => operands(a,k,ctx),
    insert: (a,k,ctx) => operands(a,k,ctx),
  }
  for (const kind of ['Shape','Solid','Shell','Face','Wire','Edge','Compound','Part','Sketch','Curve','CompSolid']) handlers[kind]=(a,k) => {
    const source=get(a,k,'obj',0), children=shapeList(get(a,k,'children',6)??k.shapes)
    if (isKernelShape(source)) return shapeValue(source.shape.clone(),kind,{...metadata(source),...(source.children?{children:source.children}:{}),label:get(a,k,'label',1,source.label),color:get(a,k,'color',2,source.color)})
    if (children.length) return shapeValue(R.makeCompound(children.map(v=>v.shape.clone())),kind,{label:get(a,k,'label',1),color:get(a,k,'color',2),children})
    if (source?.ShapeType) return shapeValue(R.cast(source),kind,{label:k.label,color:k.color})
    if (Array.isArray(source)) {const values=shapeList(source);return shapeValue(R.makeCompound(values.map(v=>v.shape.clone())),kind,{children:values,label:k.label,color:k.color})}
    throw new Error(`${kind} requires a shape or children`)
  }
  for(const [name,argument,kind] of [['BasePartObject','part','Part'],['BaseSketchObject','obj','Sketch'],['BaseCurveObject','curve','Curve'],['BaseLineObject','curve','Wire'],['BaseEdgeObject','curve','Edge']])handlers[name]=(a,k)=>{
    const source=get(a,k,argument,0)
    if(!isKernelShape(source))throw new Error(`${name} requires a native shape`)
    let value=shapeValue(source.shape.clone(),kind,{...metadata(source),...(source.children?{children:source.children}:{})})
    if(name==='BasePartObject'||name==='BaseSketchObject'){
      value=shapeValue(alignShape(value.shape,get(a,k,'align',2,null)),kind,metadata(value))
      value=transformShape(value,{rotation:get(a,k,'rotation',1,name==='BasePartObject'?[0,0,0]:0)})
    }
    return Object.assign(value,{mode:enumName(get(a,k,'mode',name==='BasePartObject'||name==='BaseSketchObject'?3:1,'ADD'))})
  }
  for (const name of ['Hole','CounterBoreHole','CounterSinkHole']) handlers[name]=(a,k,ctx)=>{
    const radius=requirePositive(get(a,k,'radius',0),'radius')
    let depth=get(a,k,'depth',name==='Hole'?1:name==='CounterSinkHole'?2:3)
    if(depth==null){const body=ctx.current()?.shape;if(!body)throw new Error('A hole depth must be provided outside BuildPart');const [min,max]=body.shape.boundingBox.bounds;depth=Math.hypot(...min.map((v,i)=>max[i]-v))*2}
    requirePositive(depth,'depth')
    let tool=shapeValue(R.makeCylinder(radius,depth,[0,0,-depth]),'Hole')
    if(name==='CounterBoreHole')tool=unionShapes([tool,shapeValue(R.makeCylinder(get(a,k,'counter_bore_radius',1),get(a,k,'counter_bore_depth',2),[0,0,-get(a,k,'counter_bore_depth',2)]),'Solid')])!
    if(name==='CounterSinkHole'){const outer=get(a,k,'counter_sink_radius',1), angle=get(a,k,'counter_sink_angle',3,82), height=outer/Math.tan(radians(angle/2)); const cone=handlers.Cone([0,outer,height],{align:['CENTER','CENTER','MAX']},ctx); tool=unionShapes([tool,cone])!}
    ;(tool as any).mode='SUBTRACT'; return tool
  }
  return handlers
}

/** Tessellation is always computed from the live OpenCascade BRep. */
export function meshShape(value: KernelShape, options: RenderOptions = {}): MeshData {
  const shape=value.shape, oc=R.getOC() as any
  const mesh=shape.mesh({tolerance:options.tolerance??0.1,angularTolerance:options.angularTolerance??0.1})
  const lineMesh=shape.meshEdges({tolerance:options.tolerance??0.1,angularTolerance:options.angularTolerance??0.1})
  // Replicad stores pairs of line-segment endpoints; join each edge's segments.
  const edges=lineMesh.edgeGroups.map(group=>{
    const segments=lineMesh.lines.slice(group.start*3,(group.start+group.count)*3)
    const points:number[]=[]
    for(let i=0;i<segments.length;i+=6){if(!points.length)points.push(...segments.slice(i,i+3));points.push(...segments.slice(i+3,i+6))}
    return points
  }).filter(v=>v.length>=6)
  let area=0,volume=0
  if(shape instanceof R.Face || R.isShape3D(shape)) area=R.measureArea(shape as R.Face|R.Shape3D)
  if(R.isShape3D(shape))volume=R.measureVolume(shape as R.Shape3D)
  const analyzer=new oc.BRepCheck_Analyzer(shape.wrapped,true,false,false)
  let valid:boolean;try{valid=analyzer.IsValid()}finally{analyzer.delete()}
  const positions=Array.from(mesh.vertices), normals=Array.from(mesh.normals), indices=Array.from(mesh.triangles)
  const vertices=shape instanceof R.Vertex?tuple((shape as any).asTuple?.()??(shape as any).point??shape.boundingBox.center):[]
  const color=(value.color as any)?.toTuple?.()??(value.color as any)?.rgba??value.color
  return {positions,normals,indices,edges,vertices,volume:Math.abs(volume),area,valid,kind:value.kind,...(value.label?{name:value.label}:{}),...(color?{color}:{}),...(value.assemblyPath?{assemblyPath:value.assemblyPath}:{})}
}
