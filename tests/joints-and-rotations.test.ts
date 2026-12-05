import { beforeAll, describe, expect, test } from 'vitest'
import { BrowserKernel } from '../lib/kernel'
import { applyOperator, callMethod, getProperty } from '../lib/kernel/values'
import type { KernelContext, KernelShape } from '../lib/kernel/types'

let kernel: BrowserKernel
let ctx: KernelContext

beforeAll(async () => {
  kernel = await BrowserKernel.create()
  ctx = kernel.context
}, 60_000)

const call = (name: string, args: any[] = [], kwargs: Record<string, any> = {}) => ctx.invoke(name, args, kwargs)
const method = (target: any, name: string, args: any[] = [], kwargs: Record<string, any> = {}) =>
  callMethod(target, name, args, kwargs, ctx)
const get = (target: any, name: string) => getProperty(target, name, ctx)

describe('Intrinsic/Extrinsic rotation orderings and Joint motion constraints', () => {
  test('Rot, Rotation, Location, and Plane.rotated support all Intrinsic and Extrinsic orderings and Axis-angle', () => {
    // Intrinsic.XYZ(90, 90, 0) === Extrinsic.ZYX(0, 90, 90)
    const intrXYZ = call('Rot', [90, 90, 0], { ordering: { $enum: 'Intrinsic.XYZ' } })
    const extrZYX = call('Rot', [[0, 90, 90], { $enum: 'Extrinsic.ZYX' }])
    const p1 = applyOperator('mul', [intrXYZ, [1, 2, 3]], ctx).toTuple()
    const p2 = applyOperator('mul', [extrZYX, [1, 2, 3]], ctx).toTuple()
    expect(p1[0]).toBeCloseTo(p2[0], 7)
    expect(p1[1]).toBeCloseTo(p2[1], 7)
    expect(p1[2]).toBeCloseTo(p2[2], 7)

    // Extrinsic.XYZ(90, 90, 0): first Rx(90) sends (0,1,0)->(0,0,1), then Ry(90) sends (0,0,1)->(1,0,0)
    const extrXYZ = call('Rotation', [90, 90, 0, { $enum: 'Extrinsic.XYZ' }])
    const mapped = applyOperator('mul', [extrXYZ, [0, 1, 0]], ctx).toTuple()
    expect(mapped[0]).toBeCloseTo(1, 7)
    expect(mapped[1]).toBeCloseTo(0, 7)
    expect(mapped[2]).toBeCloseTo(0, 7)

    // Proper Euler Intrinsic.ZXZ(90, 90, 0): Rz(90)*Rx(90) maps (0,0,1) -> (0,-1,0) -> (1,0,0)
    const intrZXZ = call('Rotation', [[90, 90, 0]], { ordering: { $enum: 'Intrinsic.ZXZ' } })
    const zMapped = applyOperator('mul', [intrZXZ, [0, 0, 1]], ctx).toTuple()
    expect(zMapped[0]).toBeCloseTo(1, 7)
    expect(zMapped[1]).toBeCloseTo(0, 7)
    expect(zMapped[2]).toBeCloseTo(0, 7)

    // Axis-angle overload on Rot
    const diagAxis = call('Axis', [[1, 0, 0], [0, 0, 1]])
    const aroundOffsetZ = call('Rot', [diagAxis, 180])
    const pt = applyOperator('mul', [aroundOffsetZ, [2, 0, 0]], ctx).toTuple()
    expect(pt[0]).toBeCloseTo(0, 7)
    expect(pt[1]).toBeCloseTo(0, 7)

    // Plane.rotated with Extrinsic ordering
    const rotatedPlane = method(call('Plane.XY'), 'rotated', [[90, 90, 0], { $enum: 'Extrinsic.XYZ' }])
    expect(rotatedPlane.y_dir.toTuple()[0]).toBeCloseTo(1, 7)
  })

  test('RevoluteJoint articulates attached RigidJoint parts across angles and enforces angular_range', () => {
    const base = call('Box', [10, 10, 2]) as KernelShape
    const arm = call('Box', [8, 2, 2], { align: ['MIN', 'CENTER', 'CENTER'] }) as KernelShape

    const hinge = call('RevoluteJoint', ['hinge', base], {
      axis: call('Axis', [[5, 0, 1], [0, 0, 1]]),
      angular_range: [-90, 90],
    })
    const armMount = call('RigidJoint', ['mount', arm], {
      joint_location: call('Pos', [0, 0, 0]),
    })

    method(hinge, 'connect_to', [armMount], { angle: 0 })
    const bounds0 = method(arm, 'bounding_box')
    expect(bounds0.min.X).toBeCloseTo(5, 5)
    expect(bounds0.max.X).toBeCloseTo(13, 5)

    // Re-articulate to +90 degrees without accumulating drift
    method(hinge, 'connect_to', [armMount], { angle: 90 })
    const bounds90 = method(arm, 'bounding_box')
    expect(bounds90.min.X).toBeCloseTo(4, 5)
    expect(bounds90.max.X).toBeCloseTo(6, 5)
    expect(bounds90.min.Y).toBeCloseTo(0, 5)
    expect(bounds90.max.Y).toBeCloseTo(8, 5)

    expect(() => method(hinge, 'connect_to', [armMount], { angle: 135 })).toThrow(/range/)
    expect(get(get(hinge, 'symbol'), 'is_null')).toBe(false)
  })

  test('LinearJoint, CylindricalJoint, and BallJoint position/rotate parts and enforce limits', () => {
    const rail = call('Box', [20, 4, 2]) as KernelShape
    const carriage = call('Box', [2, 2, 2]) as KernelShape
    const slide = call('LinearJoint', ['slide', rail], {
      axis: call('Axis', [[-10, 0, 2], [1, 0, 0]]),
      linear_range: [0, 20],
    })
    const carriageMount = call('RigidJoint', ['carriage_mount', carriage], {
      joint_location: call('Pos', [0, 0, 0]),
    })

    // Default position is midpoint of finite linear_range (10 -> world X = 0)
    method(slide, 'connect_to', [carriageMount])
    expect(method(carriage, 'bounding_box').center.X).toBeCloseTo(0, 5)

    method(slide, 'connect_to', [carriageMount], { position: 15 })
    expect(method(carriage, 'bounding_box').center.X).toBeCloseTo(5, 5)
    expect(() => method(slide, 'connect_to', [carriageMount], { position: 25 })).toThrow(/range/)

    // CylindricalJoint screw motion (simultaneous axial translation + rotation)
    const nut = call('Box', [4, 2, 2], { align: ['MIN', 'CENTER', 'CENTER'] }) as KernelShape
    const screw = call('CylindricalJoint', ['screw', rail], {
      axis: call('Axis', [[0, 0, 1], [0, 0, 1]]),
      linear_range: [0, 10],
      angular_range: [0, 180],
    })
    const nutMount = call('RigidJoint', ['nut_mount', nut])
    method(screw, 'connect_to', [nutMount], { position: 6, angle: 90 })
    const nutBounds = method(nut, 'bounding_box')
    expect(nutBounds.center.Z).toBeCloseTo(7, 5)
    expect(nutBounds.max.Y).toBeCloseTo(4, 5)

    // BallJoint 3-axis gimbal motion & range validation
    const socketHost = call('Box', [4, 4, 4]) as KernelShape
    const rod = call('Box', [6, 2, 2], { align: ['MIN', 'CENTER', 'CENTER'] }) as KernelShape
    const ball = call('BallJoint', ['ball', socketHost], {
      joint_location: call('Pos', [0, 0, 2]),
      angular_range: [[-45, 45], [-45, 45], [-90, 90]],
    })
    const rodMount = call('RigidJoint', ['rod_mount', rod])
    method(ball, 'connect_to', [rodMount], { angles: [0, 0, 90] })
    expect(method(rod, 'bounding_box').max.Y).toBeCloseTo(6, 5)
    expect(method(rod, 'bounding_box').center.Z).toBeCloseTo(2, 5)
    expect(() => method(ball, 'connect_to', [rodMount], { angles: [60, 0, 0] })).toThrow(/range/)
  })
})
