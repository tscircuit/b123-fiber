import * as R from 'replicad'
import { shapeList, shapeValue, type KernelContext, type KernelShape } from './types'

interface SweepOptions {
  multisection: boolean
  frenet: boolean
  transition: string
  normal?: [number, number, number]
  binormal?: KernelShape
  makeSolid?: boolean
  innerWires?: KernelShape[]
}

type Combine = (shapes: KernelShape[], mode?: string) => KernelShape | null
type Own = ReturnType<typeof R.localGC>[0]

/** A missing link must not silently turn a path into its first connected component. */
function spine(oc: KernelContext['oc'], parts: KernelShape[], role: string, own: Own): R.Wire {
  if (parts.length === 1 && parts[0].shape instanceof R.Wire) return parts[0].shape
  const builder = own(new oc.BRepBuilderAPI_MakeWire())
  for (const { shape } of parts) {
    const curve = shape instanceof R.Compound && shape.faces.map(own).length === 0
    const pieces = curve ? shape.edges.map(own) : [shape]
    for (const piece of pieces) {
      if (!(piece instanceof R.Wire || piece instanceof R.Edge)) {
        throw new TypeError(`sweep ${role} requires a wire or connected edges`)
      }
      builder.Add(piece.wrapped)
      if (!builder.IsDone()) throw new Error(`Disconnected sweep ${role}`)
    }
  }
  if (!builder.IsDone()) throw new Error(`Missing sweep ${role}`)
  return own(new R.Wire(builder.Wire()))
}

function contours({ shape }: KernelShape, own: Own): R.Wire[][] {
  if (shape instanceof R.Wire) return [[shape]]
  const faces = shape instanceof R.Face ? [shape] : shape instanceof R.Compound ? shape.faces.map(own) : []
  if (!faces.length && shape instanceof R.Compound) {
    const wires = shape.wires.map(own)
    if (wires.length) return wires.map(wire => [wire])
  }
  if (!faces.length) throw new TypeError('sweep sections must be faces or wires')
  // Replicad consumes the face wrapper when extracting wires. Keep caller-owned inputs reusable.
  return faces.map(face => [own(face.clone().outerWire()), ...face.clone().innerWires().map(own)])
}

/** Pass all stations to the same OCCT builder for interpolation, but sweep holes separately. */
export function sweepProfiles(oc: KernelContext['oc'], sections: KernelShape[], path: KernelShape[],
  options: SweepOptions, combine: Combine): KernelShape {
  if (!sections.length || !path.length) throw new Error('sweep requires a profile and a path')
  const { multisection, frenet, transition, normal, binormal, makeSolid = true, innerWires = [] } = options
  const modes = oc.BRepBuilderAPI_TransitionMode
  const corner = { TRANSFORMED: modes.BRepBuilderAPI_Transformed, ROUND: modes.BRepBuilderAPI_RoundCorner,
    RIGHT: modes.BRepBuilderAPI_RightCorner }[transition]
  if (corner === undefined) throw new TypeError(`Unsupported sweep transition ${transition}`)
  if (normal && binormal) throw new Error('Choose either a sweep normal or a binormal guide')
  if (normal && (!normal.every(Number.isFinite) || Math.hypot(...normal) < 1e-12)) {
    throw new Error('sweep normal must be finite and nonzero')
  }

  const [own, release] = R.localGC()
  try {
    const groups = sections.flatMap(profile => contours(profile, own))
    if (innerWires.length) {
      if (groups.length !== 1 || !(sections[0].shape instanceof R.Wire)) {
        throw new Error('Explicit inner_wires require one outer wire')
      }
      for (const { shape } of innerWires) {
        if (!(shape instanceof R.Wire)) throw new TypeError('inner_wires must contain wires')
        groups[0].push(shape)
      }
    }
    if (multisection && groups.length < 2) throw new Error('A multisection sweep requires at least two sections')
    if ((multisection || !makeSolid) && groups.some(group => group.length > 1)) {
      throw new Error('Holes require a single-section solid sweep')
    }
    if (makeSolid && groups.some(group => group.some(wire => !wire.isClosed))) {
      throw new Error('A solid sweep requires closed profiles')
    }

    const rail = spine(oc, path, 'path', own)
    const guide = binormal && spine(oc, [binormal], 'binormal', own)
    if (guide && own(guide.startPoint).equals(own(rail.startPoint))) {
      throw new Error('A sweep binormal must start away from the path')
    }
    const axis = normal && own(R.makeAx2(own(rail.startPoint).toTuple(), normal))

    function pipe(wires: R.Wire[]): KernelShape {
      const operation = new oc.BRepOffsetAPI_MakePipeShell(rail.wrapped)
      try {
        if (guide) operation.SetMode(guide.wrapped, true, oc.BRepFill_TypeOfContact.BRepFill_NoContact)
        else if (axis) operation.SetMode(axis)
        else operation.SetMode(frenet)
        operation.SetTransitionMode(corner)
        for (const wire of wires) operation.Add(wire.wrapped, false, !!axis)
        operation.Build()
        if (!operation.IsDone()) throw new Error('OpenCascade could not build the sweep')
        if (makeSolid && !operation.MakeSolid()) throw new Error('OpenCascade could not close the swept profile')
        const native = own(operation.Shape())
        const check = own(new oc.BRepCheck_Analyzer(native, true, false, false))
        if (!check.IsValid()) throw new Error('OpenCascade produced an invalid sweep')
        return shapeValue(own(R.cast(native)))
      } finally { operation.delete() }
    }

    if (multisection) {
      const part = pipe(groups.map(([outer]) => outer))
      return shapeValue(part.shape.clone(), makeSolid ? 'Part' : 'Shell')
    }
    const parts = groups.map(group => {
      const pipes = group.map(wire => pipe([wire]))
      if (pipes.length === 1) return pipes[0]
      const part = combine(pipes, 'SUBTRACT')
      if (!part) throw new Error('Swept holes leave no solid')
      own(part.shape)
      return part
    })
    const result = combine(parts)
    if (!result) throw new Error('The sweep produced no geometry')
    return { ...result, kind: makeSolid ? 'Part' : 'Shell' }
  } catch (error) {
    if (error instanceof Error) throw error
    throw new Error('OpenCascade could not sweep these profiles along the supplied path', { cause: error })
  } finally { release() }
}

/** Strictly decode the list here so a stray scalar cannot disappear from the middle of a path. */
export function sweepShapes(value: unknown, role: string): KernelShape[] {
  if (value == null) return []
  const items = Array.isArray(value) ? value.flat(Infinity) : [value]
  return items.map(item => {
    const [shape] = shapeList(item)
    if (!shape) throw new TypeError(`Invalid sweep ${role}`)
    return shape
  })
}
