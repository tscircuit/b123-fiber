import * as R from 'replicad'

// Split an intentionally long prism, keeping the topology of the limiting
// surface (including curved faces). The diagonal is only a safe overrun.
// Neither the target's bounds nor the centre ray determines the final depth.
export function extrudeUntil(
  face: R.Face, target: R.AnyShape, direction: [number, number, number] | undefined,
  until: string, reverse: boolean,
): R.Solid {
  if (!['NEXT', 'LAST', 'PREVIOUS', 'FIRST'].includes(until)) {
    throw new Error('extrude until must be NEXT, LAST, PREVIOUS or FIRST')
  }
  if (face.geomType !== 'PLANE') throw new Error('extrude until requires a planar profile')
  const oc = R.getOC()
  const [track, release] = R.localGC()
  try {
    if (!target.solids.map(track).length) throw new Error('extrude until requires a solid target')
    const normal = track(face.normalAt())
    const axis = direction ?? normal.toTuple()
    const length = Math.hypot(...axis)
    if (!Number.isFinite(length) || !length) throw new Error('Extrusion direction must be a finite nonzero vector')
    if (Math.abs(normal.dot(track(new R.Vector(axis)))) < length * 1e-10) {
      throw new Error('extrude until direction must not be parallel to the profile')
    }

    const bounds = track(face.boundingBox)
    bounds.add(track(target.boundingBox))
    const backwards = until === 'PREVIOUS' || until === 'FIRST'
    const far = until === 'LAST' || until === 'FIRST'
    const scale = (backwards !== reverse ? -2 : 2) * Math.hypot(bounds.width, bounds.height, bounds.depth) / length
    const vector = track(new oc.gp_Vec(axis[0] * scale, axis[1] * scale, axis[2] * scale))
    const prism = track(new oc.BRepPrimAPI_MakePrism(face.wrapped, vector, true, true))
    const whole = track(prism.Shape())
    const source = track(prism.FirstShape())
    const end = track(prism.LastShape())
    const args = track(new oc.NCollection_List_TopoDS_Shape())
    const tools = track(new oc.NCollection_List_TopoDS_Shape())
    track(args.Append(whole))
    track(tools.Append(target.wrapped))
    const split = track(new oc.BRepAlgoAPI_Splitter())
    split.SetNonDestructive(true)
    split.SetArguments(args)
    split.SetTools(tools)
    split.Build()
    if (!split.IsDone()) throw new Error('OpenCascade could not split the extrusion')

    // Locate the two outer cells using the actual cap faces. A target
    // coincident with the profile may replace the complete starting cap.
    const cells = track(R.cast(track(split.Shape()))).solids.map(track)
    if (cells.length < 2) throw new Error('extrude until found no intersection with the target')
    const faces = cells.map(cell => cell.faces.map(track))
    const changed = track(split.Modified(source))
    const start = changed.Size() === 1 ? track(changed.First()) : source
    const head = faces.findIndex(group => group.some(f => f.wrapped.IsSame(start)))
    const tail = faces.findIndex(group => group.some(f => f.wrapped.IsSame(end)))
    const incomplete = 'extrude until requires a target surface covering the entire profile'
    if (head < 0 || tail < 0 || head === tail) throw new Error(incomplete)

    // A separate obstruction in the chosen cell would leave a pocket,
    // not a single bounding surface. Require one adjoining solid.
    const boundary = far ? tail : head
    const neighbours = faces.filter((group, i) => i !== boundary &&
      group.some(f => faces[boundary].some(other => other.isSame(f))))
    if (neighbours.length !== 1) throw new Error(incomplete)
    if (!far) return cells[head].clone()

    // Discard only the overrun, keeping air gaps between separate solids.
    const body = track(R.cast(whole)).asShape3D()
    const trimmed = track(body.cut(cells[tail])).solids.map(track)
    if (trimmed.length !== 1) throw new Error(incomplete)
    return trimmed[0].clone()
  } finally {
    release()
  }
}
