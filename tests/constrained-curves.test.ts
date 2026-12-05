import { beforeAll, describe, expect, test } from 'vitest'
import { BrowserKernel } from '../lib/kernel'
import { KernelAxis, KernelPlane } from '../lib/kernel/values'
import type { KernelShape } from '../lib/kernel/types'

let kernel: BrowserKernel
const invoke = (name: string, args: any[] = [], kwargs: Record<string, any> = {}) => kernel.context.invoke(name, args, kwargs)
const shape = (name: string, args: any[] = [], kwargs: Record<string, any> = {}) => invoke(name, args, kwargs) as KernelShape

beforeAll(async () => {
  kernel = await BrowserKernel.create()
}, 60_000)

describe('conical helices, curved/surface IntersectingLine, and constrained curve solvers', () => {
  test('Helix and Edge.make_helix construct tapered conical BRep helices with exact start/end radii', () => {
    const coneAngle = 15
    const height = 10
    const r0 = 4
    const helix = shape('Helix', [2, height, r0], { cone_angle: coneAngle })
    const start = (helix.shape as any).startPoint.toTuple()
    const end = (helix.shape as any).endPoint.toTuple()
    expect(Math.hypot(start[0], start[1])).toBeCloseTo(r0, 5)
    expect(start[2]).toBeCloseTo(0, 5)
    expect(Math.hypot(end[0], end[1])).toBeCloseTo(r0 + height * Math.tan((coneAngle * Math.PI) / 180), 4)
    expect(end[2]).toBeCloseTo(height, 5)

    const inward = invoke('Edge.make_helix', [2.5, 6, 5, [0, 0, 0], [0, 0, 1], -12, true]) as KernelShape
    const inEnd = (inward.shape as any).endPoint.toTuple()
    expect(Math.hypot(inEnd[0], inEnd[1])).toBeCloseTo(5 - 6 * Math.tan((12 * Math.PI) / 180), 4)
    expect(inEnd[2]).toBeCloseTo(6, 5)
    expect(() => shape('Helix', [2, 10, 1], { cone_angle: -45 })).toThrow(/zero radius/)
  })

  test('IntersectingLine intersects curved arcs, ellipses, 3D faces, and solids at nearest crossing', () => {
    const ellipse = shape('EllipticalCenterArc', [[6, 0], 2, 4, 0], { arc_size: 360 })
    const hitEllipse = shape('IntersectingLine', [[0, 0], [1, 0], ellipse])
    expect(kernel.context.replicad.measureLength(hitEllipse.shape)).toBeCloseTo(4, 5)

    const sphere = shape('Sphere', [3])
    const hitSolid = shape('IntersectingLine', [[-10, 0, 0], [1, 0, 0], sphere])
    expect(kernel.context.replicad.measureLength(hitSolid.shape)).toBeCloseTo(7, 4)
    expect((hitSolid.shape as any).endPoint.toTuple()[0]).toBeCloseTo(-3, 4)
  })

  test('ConstrainedLines supports qualified tangencies, fixed orientation against Axis, and elliptical curves', () => {
    const c1 = shape('CenterArc', [[0, 0], 1, 0, 360])
    const c2 = shape('CenterArc', [[3, 0], 1, 0, 360])
    const twoEnclosing = shape('ConstrainedLines', [[c1, 'ENCLOSING'], c2])
    expect(twoEnclosing.shape.edges).toHaveLength(2)

    const singleEnclosing = shape('ConstrainedLines', [[c1, 'ENCLOSING'], [c2, 'ENCLOSING']])
    expect(singleEnclosing.shape.edges).toHaveLength(1)

    const xAxis = new KernelAxis([0, 0, 0], [1, 0, 0])
    const yAxis = new KernelAxis([0, 0, 0], [0, 1, 0])
    const oriented = shape('ConstrainedLines', [c1, xAxis], { angle: 30 })
    expect(oriented.shape.edges).toHaveLength(2)
    for (const e of oriented.shape.edges) {
      expect(kernel.context.replicad.measureDistanceBetween(c1.shape, e)).toBeLessThan(1e-5)
      expect(Math.abs(e.endPoint.toTuple()[1])).toBeLessThan(1e-5)
    }

    const dirQual = shape('ConstrainedLines', [[c1, 'ENCLOSING'], yAxis], { direction: [1, 1] })
    expect(dirQual.shape.edges).toHaveLength(1)

    const eA = shape('EllipticalCenterArc', [[-5, 0], 2, 1, 0], { arc_size: 360 })
    const eB = shape('EllipticalCenterArc', [[5, 0], 1.5, 2.5, 0], { arc_size: 360 })
    const ellipseTangents = shape('ConstrainedLines', [eA, eB])
    expect(ellipseTangents.shape.edges.length).toBeGreaterThanOrEqual(4)
  })

  test('ConstrainedArcs solves 2-tan+radius qualifiers, center_on loci, 3-tan Apollonius, and fixed-center circles', () => {
    const left = shape('CenterArc', [[-2, 0], 0.75, 0, 360])
    const right = shape('CenterArc', [[2, 0], 1, 0, 360])
    const outsideArcs = invoke('Edge.make_constrained_arcs', [[right, 'OUTSIDE'], [left, 'OUTSIDE']], { radius: 6 }) as KernelShape[]
    expect(outsideArcs.length).toBe(2)
    const enclosingArcs = invoke('Edge.make_constrained_arcs', [[right, 'ENCLOSING'], [left, 'ENCLOSING']], { radius: 8 }) as KernelShape[]
    expect(enclosingArcs.length).toBe(2)

    const l1 = shape('Line', [[-10, 0], [10, 0]])
    const l2 = shape('Line', [[0, -10], [0, 10]])
    const locus = shape('Line', [[3, -10], [3, 10]])
    const onLocus = shape('ConstrainedArcs', [l1, l2], { center_on: locus, sagitta: 'SHORT' })
    expect(onLocus.shape.edges).toHaveLength(2)
    for (const e of onLocus.shape.edges) {
      expect(kernel.context.replicad.measureLength(e)).toBeCloseTo((3 * Math.PI) / 2, 4)
    }

    const p1 = shape('PolarLine', [[0, 0], 4, 60])
    const p2 = shape('PolarLine', [[0, 0], 4, 40])
    const a3 = shape('CenterArc', [[0, 0], 4, 0, 90])
    const tan3 = invoke('Edge.make_constrained_arcs', [p1, p2, a3]) as KernelShape[]
    expect(tan3).toHaveLength(1)
    expect(kernel.context.replicad.measureDistanceBetween(tan3[0]!.shape, p1.shape)).toBeLessThan(1e-5)
    expect(kernel.context.replicad.measureDistanceBetween(tan3[0]!.shape, p2.shape)).toBeLessThan(1e-5)
    const tan3Long = invoke('Edge.make_constrained_arcs', [p1, p2, a3], { sagitta: 'LONG' }) as KernelShape[]
    expect(kernel.context.replicad.measureDistanceBetween(tan3Long[0]!.shape, a3.shape)).toBeLessThan(1e-5)

    const yAxis = new KernelAxis([0, 0, 0], [0, 1, 0])
    const fixedCenter = invoke('Edge.make_constrained_arcs', [yAxis], { center: [-2, 1] }) as KernelShape[]
    expect(fixedCenter).toHaveLength(1)
    expect(kernel.context.replicad.measureLength(fixedCenter[0]!.shape)).toBeCloseTo(4 * Math.PI, 5)

    const tanOnRad = invoke('Edge.make_constrained_arcs', [l1], { radius: 1, center_on: shape('Line', [[2, -5], [2, 5]]) }) as KernelShape[]
    expect(tanOnRad).toHaveLength(2)
  })

  test('DoubleTangentArc and geometric curve limits support polylines, curved arcs, axes, and planes', () => {
    const poly = shape('Polyline', [[20, -10], [10, 0], [20, 10]])
    const dtaPoly = shape('DoubleTangentArc', [[0, 0], [1, 0], poly], { keep: 'BOTTOM' })
    expect(kernel.context.replicad.measureDistanceBetween(dtaPoly.shape, poly.shape)).toBeLessThan(1e-4)

    const targetCircle = shape('CenterArc', [[10, 4], 3, 0, 360])
    const dtaCurve = shape('DoubleTangentArc', [[0, 0], [1, 0], targetCircle])
    expect(kernel.context.replicad.measureDistanceBetween(dtaCurve.shape, targetCircle.shape)).toBeLessThan(1e-4)

    const limitLine = shape('Line', [[1, 0], [2, 1]])
    const trimmedCenterArc = shape('CenterArc', [[1, 0], 1, 0, limitLine])
    expect(kernel.context.replicad.measureLength(trimmedCenterArc.shape)).toBeCloseTo(Math.PI / 4, 4)

    const diagAxis = new KernelAxis([0, 0, 0], [1, 1, 0])
    const polarTrim = shape('PolarLine', [[Math.SQRT2, 0], diagAxis], { angle: 135 })
    expect(kernel.context.replicad.measureLength(polarTrim.shape)).toBeCloseTo(1, 5)

    const jernTrim = shape('JernArc', [[-1, -1], [1, 0], 1, new KernelPlane([0, 0, 0], [0, 1, 0], [1, 0, 0])])
    expect(kernel.context.replicad.measureLength(jernTrim.shape)).toBeCloseTo(Math.PI / 2, 4)
  })
})
