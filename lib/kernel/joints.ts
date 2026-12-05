import { isKernelShape, shapeValue, type KernelContext, type KernelShape } from './types'
import {
  KernelAxis,
  KernelLocation,
  KernelPlane,
  KernelVector,
  setProperty,
  vectorTuple,
} from './values'

type Tuple = [number, number, number]
type Matrix4 = number[][]

const EPS = 1e-7
const degToRad = (deg: number) => (deg * Math.PI) / 180

const identity4 = (): Matrix4 => [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
]

const mul4 = (a: Matrix4, b: Matrix4): Matrix4 =>
  a.map(row => b[0]!.map((_, c) => row.reduce((sum, v, k) => sum + v * b[k]![c]!, 0)))

function invRigid4(m: Matrix4): Matrix4 {
  const out = identity4()
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) out[i]![j] = m[j]![i]!
  }
  for (let i = 0; i < 3; i++) {
    out[i]![3] = -(out[i]![0]! * m[0]![3]! + out[i]![1]! * m[1]![3]! + out[i]![2]! * m[2]![3]!)
  }
  return out
}

function transformVec(m: Matrix4, p: Tuple, isDir = false): KernelVector {
  const w = isDir ? 0 : 1
  return new KernelVector(
    m[0]![0]! * p[0] + m[0]![1]! * p[1] + m[0]![2]! * p[2] + m[0]![3]! * w,
    m[1]![0]! * p[0] + m[1]![1]! * p[1] + m[1]![2]! * p[2] + m[1]![3]! * w,
    m[2]![0]! * p[0] + m[2]![1]! * p[1] + m[2]![2]! * p[2] + m[2]![3]! * w,
  )
}

function axisRotation4(axis: 'X' | 'Y' | 'Z', angleDeg: number): Matrix4 {
  const r = degToRad(angleDeg)
  const c = Math.cos(r)
  const s = Math.sin(r)
  if (axis === 'X') {
    return [
      [1, 0, 0, 0],
      [0, c, -s, 0],
      [0, s, c, 0],
      [0, 0, 0, 1],
    ]
  }
  if (axis === 'Y') {
    return [
      [c, 0, s, 0],
      [0, 1, 0, 0],
      [-s, 0, c, 0],
      [0, 0, 0, 1],
    ]
  }
  return [
    [c, -s, 0, 0],
    [s, c, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ]
}

function arbitraryAxisRotation4(direction: Tuple, angleDeg: number, origin: Tuple = [0, 0, 0]): Matrix4 {
  const len = Math.hypot(direction[0], direction[1], direction[2])
  if (len < EPS) throw new Error('Axis direction must be non-zero')
  const x = direction[0] / len
  const y = direction[1] / len
  const z = direction[2] / len
  const r = degToRad(angleDeg)
  const c = Math.cos(r)
  const s = Math.sin(r)
  const t = 1 - c
  const m: Matrix4 = [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y, 0],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x, 0],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c, 0],
    [0, 0, 0, 1],
  ]
  const rotatedOrigin = transformVec(m, origin).toTuple()
  m[0]![3] = origin[0] - rotatedOrigin[0]
  m[1]![3] = origin[1] - rotatedOrigin[1]
  m[2]![3] = origin[2] - rotatedOrigin[2]
  return m
}

function parseOrderingSpec(ordering: any): { intrinsic: boolean; axes: ['X' | 'Y' | 'Z', 'X' | 'Y' | 'Z', 'X' | 'Y' | 'Z'] } {
  if (ordering == null) return { intrinsic: true, axes: ['X', 'Y', 'Z'] }
  const raw = String(ordering?.$enum ?? ordering?.name ?? ordering?.value ?? ordering).trim()
  const parts = raw.split('.')
  const seq = (parts.at(-1) ?? '').toUpperCase()
  const prefix = parts.length > 1 ? parts[0]!.toUpperCase() : 'INTRINSIC'
  if (seq.length !== 3 || !/^[XYZ]{3}$/.test(seq)) {
    throw new Error(`Invalid rotation ordering: ${raw}`)
  }
  if (prefix !== 'INTRINSIC' && prefix !== 'EXTRINSIC') {
    throw new Error(`Invalid rotation frame kind: ${raw}`)
  }
  return {
    intrinsic: prefix === 'INTRINSIC',
    axes: [seq[0] as 'X' | 'Y' | 'Z', seq[1] as 'X' | 'Y' | 'Z', seq[2] as 'X' | 'Y' | 'Z'],
  }
}

/** Compute 4x4 rotation matrix for any Intrinsic or Extrinsic 3-axis Euler/Tait-Bryan ordering. */
export function orderedRotationMatrix(angles: Tuple, ordering?: any): Matrix4 {
  const { intrinsic, axes } = parseOrderingSpec(ordering)
  const m0 = axisRotation4(axes[0], angles[0])
  const m1 = axisRotation4(axes[1], angles[1])
  const m2 = axisRotation4(axes[2], angles[2])
  // Intrinsic A-B-C composes R_A(a0) * R_B(a1) * R_C(a2); Extrinsic A-B-C composes R_C(a2) * R_B(a1) * R_A(a0).
  return intrinsic ? mul4(mul4(m0, m1), m2) : mul4(mul4(m2, m1), m0)
}

function isOrderingArg(value: any): boolean {
  if (value == null) return false
  const raw = String(value?.$enum ?? value?.name ?? value?.value ?? (typeof value === 'string' ? value : ''))
  return /^(Intrinsic|Extrinsic)\.[XYZ]{3}$/i.test(raw) || /^[XYZ]{3}$/i.test(raw)
}

/** Construct a `Rotation` / `Rot` `KernelLocation` supporting all build123d overloads and orderings. */
export function createRotationLocation(args: any[], kwargs: Record<string, any>): KernelLocation {
  // Overload 1: Rotation(axis: Axis, angle: number)
  const first = kwargs.axis ?? args[0]
  if (first instanceof KernelAxis || first?.__cadValue === 'Axis') {
    const angle = Number(kwargs.angle ?? args[1] ?? 0)
    return new KernelLocation(
      undefined,
      undefined,
      arbitraryAxisRotation4(vectorTuple(first.direction), angle, vectorTuple(first.position)),
    )
  }

  // Overload 2: Rotation(loc_or_rot: KernelLocation, ordering?)
  if (first instanceof KernelLocation) {
    return new KernelLocation([0, 0, 0], first.orientation)
  }

  // Overload 3: Rotation(rotation_tuple_or_vector, ordering?)
  if (
    kwargs.rotation !== undefined ||
    (args.length >= 1 && typeof args[0] !== 'number' && args[0] !== undefined && !isOrderingArg(args[0]))
  ) {
    const rotTuple = vectorTuple(kwargs.rotation ?? args[0])
    const ordering = kwargs.ordering ?? args[1]
    return new KernelLocation(undefined, undefined, orderedRotationMatrix(rotTuple, ordering))
  }

  // Overload 4: Rotation(X=0, Y=0, Z=0, ordering=Intrinsic.XYZ)
  let ordering = kwargs.ordering
  const numericArgs: number[] = []
  for (const a of args) {
    if (isOrderingArg(a)) ordering = a
    else if (a !== undefined) numericArgs.push(Number(a))
  }
  const rx = Number(kwargs.X ?? kwargs.x ?? numericArgs[0] ?? 0)
  const ry = Number(kwargs.Y ?? kwargs.y ?? numericArgs[1] ?? 0)
  const rz = Number(kwargs.Z ?? kwargs.z ?? numericArgs[2] ?? 0)
  return new KernelLocation(undefined, undefined, orderedRotationMatrix([rx, ry, rz], ordering))
}

// ============================================================================
// Build123d Joint Classes & Motion Constraints
// ============================================================================

function locMul(a: KernelLocation, b: KernelLocation): KernelLocation {
  return new KernelLocation(undefined, undefined, mul4(a.matrix, b.matrix))
}

function locInv(a: KernelLocation): KernelLocation {
  return new KernelLocation(undefined, undefined, invRigid4(a.matrix))
}

function axisToLocation(axis: KernelAxis): KernelLocation {
  const dir = axis.direction
  const fallback: Tuple = Math.abs(dir.X) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  return new KernelPlane(axis.position, fallback, dir).location
}

function locateAxis(axis: KernelAxis, loc: KernelLocation): KernelAxis {
  return new KernelAxis(
    transformVec(loc.matrix, axis.position.toTuple()),
    transformVec(loc.matrix, axis.direction.toTuple(), true),
  )
}

function rotateVecAroundAxis(vec: KernelVector, axis: KernelAxis, angleDeg: number): KernelVector {
  const m = arbitraryAxisRotation4(axis.direction.toTuple(), angleDeg, [0, 0, 0])
  return transformVec(m, vec.toTuple(), true)
}

function getParentLocation(parent: any): KernelLocation {
  if (!parent) return new KernelLocation()
  if (parent.location instanceof KernelLocation) return parent.location
  if (parent.shape?.location instanceof KernelLocation) return parent.shape.location
  return new KernelLocation()
}

function resolveTargetShape(parent: any): KernelShape {
  if (isKernelShape(parent)) return parent
  if (isKernelShape(parent?.shape)) return parent.shape
  throw new Error('Joint parent does not have a resolved CAD shape')
}

function ensureLocation(val: any): KernelLocation {
  if (val == null) return new KernelLocation()
  if (val instanceof KernelLocation) return val
  if (val instanceof KernelPlane) return val.location
  if (val instanceof KernelAxis) return axisToLocation(val)
  return new KernelLocation(vectorTuple(val))
}

function ensureAxis(val: any): KernelAxis {
  if (val == null) return new KernelAxis([0, 0, 0], [0, 0, 1])
  if (val instanceof KernelAxis) return val
  return new KernelAxis(val.position ?? [0, 0, 0], val.direction ?? [0, 0, 1])
}

function ensurePlane(val: any): KernelPlane {
  if (val == null) return new KernelPlane([0, 0, 0], [1, 0, 0], [0, 0, 1])
  if (val instanceof KernelPlane) return val
  return new KernelPlane(val.origin ?? [0, 0, 0], val.x_dir ?? [1, 0, 0], val.z_dir ?? [0, 0, 1])
}

function parseRange2(val: any, fallback: [number, number]): [number, number] {
  if (!Array.isArray(val) || val.length < 2) return fallback
  const lo = Number(val[0])
  const hi = Number(val[1])
  if (Number.isNaN(lo) || Number.isNaN(hi) || lo > hi) {
    throw new RangeError(`Invalid joint range [${val[0]}, ${val[1]}]`)
  }
  return [lo, hi]
}

function checkNormalToAxis(axis: KernelAxis, angleRef: any): KernelVector {
  const ref = new KernelVector(...vectorTuple(angleRef)).normalized()
  if (Math.abs(axis.direction.dot(ref)) > 1e-5) {
    throw new Error('angle_reference must be normal to axis')
  }
  return ref
}

function buildJointSymbol(joint: any, ctx: KernelContext): KernelShape {
  const r = ctx.replicad
  const parentShape = resolveTargetShape(joint.parent)
  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = parentShape.shape.boundingBox.bounds
  const diag = Math.max(Math.hypot(maxX - minX, maxY - minY, maxZ - minZ), 6)
  const loc: KernelLocation = joint.location
  const kind = joint.__cadValue

  let edges: any[] = []
  if (kind === 'RigidJoint' || kind === 'Joint') {
    const s = diag / 12
    edges = [
      r.makeLine([0, 0, 0], [s, 0, 0]),
      r.makeLine([0, 0, 0], [0, s, 0]),
      r.makeLine([0, 0, 0], [0, 0, s]),
    ]
  } else if (kind === 'RevoluteJoint') {
    const rad = diag / 30
    edges = [
      r.makeLine([0, 0, 0], [0, 0, rad * 10]),
      r.makeCircle(rad, [0, 0, 0], [0, 0, 1]),
      r.makeLine([0, 0, 0], [rad, 0, 0]),
    ]
  } else if (kind === 'LinearJoint' || kind === 'CylindricalJoint') {
    const lo = Number.isFinite(joint.linear_range[0]) ? joint.linear_range[0] : 0
    const hi = Number.isFinite(joint.linear_range[1]) ? joint.linear_range[1] : lo + diag / 2
    const span = Math.max(hi - lo, diag / 10)
    const rad = span / 15
    edges = [
      r.makeLine([0, 0, lo], [0, 0, lo + span]),
      r.makeCircle(rad, [0, 0, 0], [0, 0, 1]),
      ...(kind === 'CylindricalJoint' ? [r.makeLine([0, 0, 0], [rad, 0, 0])] : []),
    ]
  } else if (kind === 'BallJoint') {
    const rad = diag / 30
    edges = [
      r.makeCircle(rad, [0, 0, 0], [0, 0, 1]),
      r.makeCircle(rad, [0, 0, 0], [0, 1, 0]),
      r.makeCircle(rad, [0, 0, 0], [1, 0, 0]),
    ]
  }

  const compound = shapeValue(r.makeCompound(edges), 'Compound')
  setProperty(compound, 'location', loc, ctx)
  return compound
}

export function computeJointRelativeTo(joint: any, other: any, kwargs: Record<string, any> = {}): KernelLocation {
  const selfKind = joint?.__cadValue
  const otherKind = other?.__cadValue
  if (!otherKind || !String(otherKind).endsWith('Joint')) {
    throw new TypeError('other must be a Joint instance')
  }

  if (selfKind === 'RigidJoint' || selfKind === 'Joint') {
    if (otherKind === 'RigidJoint' || otherKind === 'Joint') {
      return locMul(joint.relative_location, locInv(other.relative_location))
    }
    if (otherKind === 'RevoluteJoint') {
      return locInv(computeJointRelativeTo(other, joint, { angle: kwargs.angle }))
    }
    if (otherKind === 'LinearJoint') {
      return locInv(computeJointRelativeTo(other, joint, { position: kwargs.position }))
    }
    if (otherKind === 'CylindricalJoint') {
      return locInv(computeJointRelativeTo(other, joint, { position: kwargs.position, angle: kwargs.angle }))
    }
    if (otherKind === 'BallJoint') {
      return locInv(computeJointRelativeTo(other, joint, { angles: kwargs.angles }))
    }
    throw new TypeError(`Unsupported target joint kind ${otherKind}`)
  }

  if (selfKind === 'RevoluteJoint') {
    if (otherKind !== 'RigidJoint' && otherKind !== 'Joint') {
      throw new TypeError(`RevoluteJoint can only connect to RigidJoint, not ${otherKind}`)
    }
    const [minA, maxA] = joint.angular_range as [number, number]
    const rawAngle = kwargs.angle == null ? minA : Number(kwargs.angle)
    if (rawAngle < minA - EPS || rawAngle > maxA + EPS) {
      throw new RangeError(`angle (${rawAngle}) must be in range of [${minA}, ${maxA}]`)
    }
    joint.angle = rawAngle
    const angleDeg = rawAngle === 0 ? 360 : rawAngle
    let rotation: KernelLocation
    if (joint._angleReferenceProvided) {
      // Rotate angle_reference in world/local axis frame around direction of relative_axis
      const localAxis = new KernelAxis([0, 0, 0], joint.relative_axis.direction)
      const rotatedX = rotateVecAroundAxis(joint.angle_reference, localAxis, angleDeg)
      rotation = new KernelPlane([0, 0, 0], rotatedX, joint.relative_axis.direction).location
    } else {
      rotation = new KernelLocation([0, 0, 0], [0, 0, angleDeg])
    }
    return locMul(locMul(axisToLocation(joint.relative_axis), rotation), locInv(other.relative_location))
  }

  if (selfKind === 'LinearJoint') {
    if (otherKind !== 'RigidJoint' && otherKind !== 'Joint' && otherKind !== 'RevoluteJoint') {
      throw new TypeError(`LinearJoint can only connect to RigidJoint or RevoluteJoint, not ${otherKind}`)
    }
    const [minP, maxP] = joint.linear_range as [number, number]
    const defaultPos = Number.isFinite(maxP) ? (minP + maxP) / 2 : minP
    const pos = kwargs.position == null ? defaultPos : Number(kwargs.position)
    if (pos < minP - EPS || pos > maxP + EPS) {
      throw new RangeError(`position (${pos}) must be in range of [${minP}, ${maxP}]`)
    }
    joint.position = pos

    let rotation = new KernelLocation()
    let otherRelLoc: KernelLocation
    if (otherKind === 'RevoluteJoint') {
      const [minA, maxA] = other.angular_range as [number, number]
      const ang = kwargs.angle == null ? minA : Number(kwargs.angle)
      if (ang < minA - EPS || ang > maxA + EPS) {
        throw new RangeError(`angle (${ang}) must be in range of [${minA}, ${maxA}]`)
      }
      joint.angle = ang
      other.angle = ang
      const localAxis = new KernelAxis([0, 0, 0], other.relative_axis.direction)
      const rotatedX = rotateVecAroundAxis(other.angle_reference, localAxis, ang)
      rotation = new KernelPlane([0, 0, 0], rotatedX, other.relative_axis.direction).location
      otherRelLoc = new KernelLocation(other.relative_axis.position)
    } else {
      joint.angle = 0
      otherRelLoc = other.relative_location
    }

    const translatedPos = joint.relative_axis.position.add(joint.relative_axis.direction.multiply(pos))
    const jointRelPos = locMul(new KernelLocation(translatedPos), rotation)
    return locMul(jointRelPos, locInv(otherRelLoc))
  }

  if (selfKind === 'CylindricalJoint') {
    if (otherKind !== 'RigidJoint' && otherKind !== 'Joint') {
      throw new TypeError(`CylindricalJoint can only connect to RigidJoint, not ${otherKind}`)
    }
    const [minP, maxP] = joint.linear_range as [number, number]
    const defaultPos = Number.isFinite(maxP) ? (minP + maxP) / 2 : minP
    const pos = kwargs.position == null ? defaultPos : Number(kwargs.position)
    if (pos < minP - EPS || pos > maxP + EPS) {
      throw new RangeError(`position (${pos}) must be in range of [${minP}, ${maxP}]`)
    }
    const [minA, maxA] = joint.angular_range as [number, number]
    const defaultAng = (minA + maxA) / 2
    const ang = kwargs.angle == null ? defaultAng : Number(kwargs.angle)
    if (ang < minA - EPS || ang > maxA + EPS) {
      throw new RangeError(`angle (${ang}) must be in range of [${minA}, ${maxA}]`)
    }
    joint.position = pos
    joint.linear_position = pos
    joint.angle = ang
    joint.rotational_position = ang

    const jointRelPos = new KernelLocation(
      joint.relative_axis.position.add(joint.relative_axis.direction.multiply(pos)),
    )
    const localAxis = new KernelAxis([0, 0, 0], joint.relative_axis.direction)
    const rotatedX = rotateVecAroundAxis(joint.angle_reference, localAxis, ang)
    const jointRot = new KernelPlane([0, 0, 0], rotatedX, joint.relative_axis.direction).location
    return locMul(locMul(jointRelPos, jointRot), locInv(other.relative_location))
  }

  if (selfKind === 'BallJoint') {
    if (otherKind !== 'RigidJoint' && otherKind !== 'Joint') {
      throw new TypeError(`BallJoint can only connect to RigidJoint, not ${otherKind}`)
    }
    const ranges = joint.angular_range as [[number, number], [number, number], [number, number]]
    let angleRot: KernelLocation
    let rawTuple: Tuple
    if (kwargs.angles == null) {
      rawTuple = [ranges[0][0], ranges[1][0], ranges[2][0]]
      angleRot = new KernelLocation([0, 0, 0], rawTuple)
    } else if (kwargs.angles instanceof KernelLocation) {
      angleRot = new KernelLocation([0, 0, 0], kwargs.angles.orientation)
      rawTuple = angleRot.orientation.toTuple()
    } else {
      rawTuple = vectorTuple(kwargs.angles)
      angleRot = new KernelLocation([0, 0, 0], rawTuple)
    }

    const combinedRot = locMul(angleRot, joint.angle_reference.location)
    const checkAngles =
      joint.angle_reference.origin.length < EPS &&
      joint.angle_reference.x_dir.sub([1, 0, 0]).length < EPS &&
      joint.angle_reference.z_dir.sub([0, 0, 1]).length < EPS
        ? rawTuple
        : combinedRot.orientation.toTuple()

    for (let i = 0; i < 3; i++) {
      const [lo, hi] = ranges[i]!
      const val = checkAngles[i]!
      if (val < lo - EPS || val > hi + EPS) {
        throw new RangeError(`angles (${rawTuple.join(', ')}) must be in range of ${JSON.stringify(ranges)}`)
      }
    }
    joint.angles = new KernelVector(...rawTuple)
    return locMul(locMul(joint.relative_location, combinedRot), locInv(other.relative_location))
  }

  throw new TypeError(`Unknown joint kind ${selfKind}`)
}

export function connectJoints(
  joint: any,
  other: any,
  kwargs: Record<string, any>,
  ctx: KernelContext,
): null {
  const rel = computeJointRelativeTo(joint, other, kwargs)
  const parentLoc = getParentLocation(joint.parent)
  const targetWorldLoc = locMul(parentLoc, rel)
  const targetShape = resolveTargetShape(other.parent)
  setProperty(targetShape, 'location', targetWorldLoc, ctx)
  joint.connected_to = other
  other.connected_to = joint
  return null
}

/** Factory creating `RigidJoint`, `RevoluteJoint`, `LinearJoint`, `CylindricalJoint`, or `BallJoint`. */
export function createKernelJoint(
  kind: string,
  args: any[],
  kwargs: Record<string, any>,
  ctx: KernelContext,
): any {
  const p = (idx: number, key: string, fallback?: any) =>
    kwargs[key] !== undefined ? kwargs[key] : args[idx] !== undefined ? args[idx] : fallback

  const label = String(p(0, 'label', ''))
  const explicitPart = p(1, 'to_part', null)
  const currentBuilder = ctx.current()?.kind === 'BuildPart' ? ctx.current() : null
  const parent = explicitPart ?? currentBuilder
  if (!parent) {
    throw new Error('Either specify to_part or place Joint inside a BuildPart scope')
  }
  const parentLocInv = locInv(getParentLocation(parent))

  const joint: any = {
    __cadValue: kind,
    label,
    parent,
    connected_to: null,
  }

  if (kind === 'RigidJoint' || kind === 'Joint') {
    const jointLoc = ensureLocation(p(2, 'joint_location', null))
    joint.relative_location = locMul(parentLocInv, jointLoc)
    Object.defineProperty(joint, 'location', {
      enumerable: true,
      get: () => locMul(getParentLocation(joint.parent), joint.relative_location),
    })
  } else if (kind === 'RevoluteJoint') {
    const axis = ensureAxis(p(2, 'axis', null))
    const angleRefArg = p(3, 'angle_reference', null)
    const rangeArg = p(4, 'angular_range', kwargs.range ?? [0, 360])
    joint.axis = axis
    joint.angular_range = parseRange2(rangeArg, [0, 360])
    joint._angleReferenceProvided = angleRefArg != null
    joint.angle_reference =
      angleRefArg != null
        ? checkNormalToAxis(axis, angleRefArg)
        : new KernelPlane([0, 0, 0], Math.abs(axis.direction.X) < 0.9 ? [1, 0, 0] : [0, 1, 0], axis.direction).x_dir
    joint.angle = null
    joint.relative_axis = locateAxis(axis, parentLocInv)
    Object.defineProperty(joint, 'location', {
      enumerable: true,
      get: () => locMul(getParentLocation(joint.parent), axisToLocation(joint.relative_axis)),
    })
  } else if (kind === 'LinearJoint') {
    const axis = ensureAxis(p(2, 'axis', null))
    const rangeArg = p(3, 'linear_range', kwargs.range ?? [0, Infinity])
    joint.axis = axis
    joint.linear_range = parseRange2(rangeArg, [0, Infinity])
    joint.position = null
    joint.angle = null
    joint.relative_axis = locateAxis(axis, parentLocInv)
    Object.defineProperty(joint, 'location', {
      enumerable: true,
      get: () => locMul(getParentLocation(joint.parent), axisToLocation(joint.relative_axis)),
    })
  } else if (kind === 'CylindricalJoint') {
    const axis = ensureAxis(p(2, 'axis', null))
    const angleRefArg = p(3, 'angle_reference', null)
    const linRangeArg = p(4, 'linear_range', [0, Infinity])
    const angRangeArg = p(5, 'angular_range', [0, 360])
    joint.axis = axis
    joint.linear_range = parseRange2(linRangeArg, [0, Infinity])
    joint.angular_range = parseRange2(angRangeArg, [0, 360])
    joint.angle_reference =
      angleRefArg != null
        ? checkNormalToAxis(axis, angleRefArg)
        : new KernelPlane([0, 0, 0], Math.abs(axis.direction.X) < 0.9 ? [1, 0, 0] : [0, 1, 0], axis.direction).x_dir
    joint.position = null
    joint.angle = null
    joint.linear_position = null
    joint.rotational_position = null
    joint.relative_axis = locateAxis(axis, parentLocInv)
    Object.defineProperty(joint, 'location', {
      enumerable: true,
      get: () => locMul(getParentLocation(joint.parent), axisToLocation(joint.relative_axis)),
    })
  } else if (kind === 'BallJoint') {
    const jointLoc = ensureLocation(p(2, 'joint_location', null))
    const rangesArg = p(3, 'angular_range', [
      [0, 360],
      [0, 360],
      [0, 360],
    ])
    const angleRefPlane = ensurePlane(p(4, 'angle_reference', null))
    joint.relative_location = locMul(parentLocInv, jointLoc)
    joint.angular_range = [
      parseRange2(rangesArg?.[0], [0, 360]),
      parseRange2(rangesArg?.[1], [0, 360]),
      parseRange2(rangesArg?.[2], [0, 360]),
    ]
    joint.angle_reference = angleRefPlane
    joint.angles = null
    Object.defineProperty(joint, 'location', {
      enumerable: true,
      get: () => locMul(getParentLocation(joint.parent), joint.relative_location),
    })
  }

  Object.defineProperty(joint, 'symbol', {
    enumerable: true,
    get: () => buildJointSymbol(joint, ctx),
  })

  joint.relative_to = (other: any, extra: Record<string, any> = {}) =>
    computeJointRelativeTo(joint, other, extra)
  joint.connect_to = (other: any, extra: Record<string, any> = {}) =>
    connectJoints(joint, other, extra, ctx)

  ;(parent as any).joints ??= {}
  ;(parent as any).joints[label] = joint
  return joint
}
