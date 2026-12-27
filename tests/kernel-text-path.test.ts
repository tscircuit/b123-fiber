import { beforeAll, describe, expect, test } from 'vitest'
import { BrowserKernel } from '../lib/kernel'
import type { KernelShape } from '../lib/kernel/types'
import { KernelPlane } from '../lib/kernel/values'

let kernel: BrowserKernel
beforeAll(async () => { kernel = await BrowserKernel.create() }, 60_000)

const shape = (name: string, args: any[], kwargs: Record<string, unknown> = {}) =>
  kernel.context.invoke(name, args, kwargs) as KernelShape
const mark = (path: KernelShape, position = 0.5, rotation = 0) =>
  shape('Text', ['I', 4], { path, align: 'CENTER', position_on_path: position, rotation }).shape.boundingBox

function near(actual: number[], expected: number[]) {
  expect(actual).toEqual(expected.map(n => expect.closeTo(n, 5)))
}

describe('Text along sketch paths', () => {
  test('a straight guide preserves flat metrics, spaces, counters and detached dots', () => {
    const path = shape('Line', [[-43, 3], [57, 3]])
    const flat = shape('Text', ['AV O i', 5]).shape
    const curved = shape('Text', ['AV O i', 5], { path, position_on_path: 0.5 }).shape
    expect(curved.faces).toHaveLength(5)
    expect(curved.faces.flatMap(face => face.innerWires())).toHaveLength(2)
    flat.faces.forEach((face, i) => {
      const [x, y] = face.boundingBox.center
      near(curved.faces[i]!.boundingBox.center, [x + 7, y + 3, 0])
    })
    near(path.shape.boundingBox.center, [7, 3, 0])
  })

  test('uses true arc length on unequal edges and the outgoing tangent at a corner', () => {
    const path = shape('Polyline', [[1, 2], [3, 2], [3, 23]])
    const half = mark(path)
    near(half.center, [3, 11.5, 0])
    const corner = mark(path, 2 / 23)
    near(corner.center, [3, 2, 0])
    expect(corner.width).toBeGreaterThan(corner.height)
    near(mark(path, 1).center, [3, 23, 0])
  })

  test('inverts a nonuniform Bezier and keeps the direction of the guide', () => {
    const path = shape('Bezier', [[0, 0], [1, 0], [2, 0], [40, 0]])
    near(mark(path).center, [20, 0, 0])
    const backwards = shape('Line', [[30, 5], [10, 5]])
    const label = shape('Text', ['I', 4], { path: backwards, text_align: ['LEFT', 'BOTTOM'] })
    expect(label.shape.boundingBox.bounds[1][1]).toBeCloseTo(5, 5)
    expect(label.shape.boundingBox.bounds[1][0]).toBeLessThan(30)
  })

  test('rotates the completed layout about the sketch origin', () => {
    const arc = shape('CenterArc', [[5, 2], 20, 0, 90])
    const d = 20 * Math.SQRT1_2
    near(mark(arc).center, [5 + d, 2 + d, 0])
    near(mark(arc, 0.5, 90).center, [-2 - d, 5 + d, 0])
    const bezier = shape('Bezier', [[20, 0], [20, 20], [0, 20]], { weights: [1, Math.SQRT1_2, 1] })
    near(mark(bezier, 1 / 3).center, [10 * Math.sqrt(3), 10, 0])
  })

  test('wraps both sides of a closed seam', () => {
    const path = shape('Polyline', [[0, 0], [20, 0], [20, 20], [0, 20]], { close: true })
    const label = (position: number) => shape('Text', ['II', 4], { path, align: 'CENTER', position_on_path: position }).shape
    const [first, second] = label(0).faces.map(f => f.boundingBox.center)
    expect(first![0]).toBeCloseTo(0, 5)
    expect(first![1]).toBeGreaterThan(0)
    expect(second![0]).toBeCloseTo(first![1], 5)
    expect(second![1]).toBeCloseTo(0, 5)
    near(label(0).boundingBox.center, label(1).boundingBox.center)
  })

  test('centres a glyph on a symmetric spline passed through a serialized plan', () => {
    const result = kernel.render({ version: 1, children: [{
      type: 'Text', children: [], props: {
        txt: 'I', font_size: 4, align: ['CENTER', 'CENTER'], position_on_path: 0.5,
        path: { $call: 'Spline', args: [[-9, 0], [0, 4], [9, 0]] },
      },
    }] })
    expect(result.meshes.length).toBeGreaterThan(0)
    const { min, max } = result.bounds!
    near(min.map((v, i) => (v + max[i]!) / 2), [0, 4, 0])
  })

  test('uses a translated and tilted sketch plane for both the path and the glyph', () => {
    const plane = new KernelPlane([5, 4, 7], [1, 0, 0], [0, -3, 4])
    kernel.context.builders.push({ kind: 'BuildSketch', shape: null, pending: [], plane, locations: [] })
    try {
      const path = shape('Line', [[1, 3], [7, 11]])
      near(mark(path).center, [9, 9.6, 11.2])
    } finally { kernel.context.builders.pop() }
  })

  test('produces extrudable faces with the same volume after a STEP round trip', () => {
    const path = shape('CenterArc', [[0, 0], 30, 135, -90])
    const flat = shape('Text', ['O', 6])
    const area = kernel.context.replicad.measureArea(flat.shape as any)
    const label = shape('Text', ['O', 6], { path, position_on_path: 0.32 })
    expect(label.shape.faces[0]!.innerWires()).toHaveLength(1)
    const solid = shape('extrude', [label], { amount: 2 })
    const stream = kernel.context.invoke('BytesIO', [])
    expect(kernel.context.invoke('export_step', [solid, stream])).toBe(true)
    const restored = shape('import_step', [stream])
    for (const part of [solid, restored]) expect(kernel.context.replicad.measureVolume(part.shape as any)).toBeCloseTo(2 * area, 5)
  })

  test('rejects invalid guides and out-of-domain centres', () => {
    const path = shape('Line', [[0, 0], [5, 0]])
    for (const value of [-0.1, 1.1, NaN]) expect(() => mark(path, value)).toThrow(/position_on_path/)
    expect(() => mark(shape('Rectangle', [5, 5]))).toThrow(/edge or wire/)
    expect(() => mark(shape('Bezier', [[0, 0, 0], [3, 2, 1], [7, 0, 0]]))).toThrow(/sketch plane/)
    expect(() => shape('Text', ['ABC', 10], { path })).toThrow(/outside the open path/)
    expect(() => shape('Text', ['  ', 4], { path })).toThrow(/visible glyph/)
  })
})

test('visual check of the actual DejaVu contours on two guides', async () => {
  function panel(path: KernelShape, label: string, x: number, y: number) {
    const sketch = shape('Text', [label, 13], { path, position_on_path: 0.5, align: ['CENTER', 'MIN'] })
    const coord = (a: number, b: number) => [a, -b].map(v => Number((v * 4).toFixed(2))).join(',')
    const guide = path.shape.edges[0]!
    const points = Array.from({ length: 101 }, (_, i) => {
      const p = guide.pointAt(i / 100)
      return coord(p.x, p.y)
    })
    const outlines = sketch.shape.faces.map(face => {
      const d = [face.clone().outerWire(), ...face.innerWires()].map(wire => {
        // A topological edge enumeration need not follow the contour.
        // CompCurve with unit intervals walks the oriented edges in order.
        const curve = new kernel.context.oc.BRepAdaptor_CompCurve(wire.wrapped, false)
        const at = (u: number) => {
          const p = curve.Value(u)
          try { return [p.X(), p.Y()] as const } finally { p.delete() }
        }
        try {
          let [x, y] = at(0), contour = 'M' + coord(x, y)
          for (let i = 0; i < curve.LastParameter(); i++) {
            const [u, v] = at(i + 1), [mx, my] = at(i + 0.5)
            // The bundled font uses lines and quadratic curves.
            const dx = 2 * mx - x - u, dy = 2 * my - y - v
            contour += Math.hypot(dx, dy) < 1e-8 ? 'L' : 'Q' + coord(mx + dx / 2, my + dy / 2) + ' '
            contour += coord(u, v)
            x = u
            y = v
          }
          return contour + 'Z'
        } finally { curve.delete() }
      })
      return `    <path d="${d.join('')}"/>`
    })
    return `  <g transform="translate(${x} ${y})">
    <polyline points="${points.join(' ')}" fill="none" stroke="#df672b" stroke-width="1.5"/>
${outlines.join('\n')}
  </g>`
  }
  const arc = shape('CenterArc', [[0, 0], 40, 155, -130])
  const curve = shape('Bezier', [[-40, 0], [-12, 21], [12, -21], [40, 0]])
  await expect(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 204" fill="#173959" fill-rule="evenodd">
  <title>Sketch outlines following a circular arc and a cubic Bezier</title>
  <rect width="760" height="204" fill="#fafaf7"/>
  <path d="M380 20v164" stroke="#c8d3dd"/>
${panel(arc, 'OPEN CAD', 190, 235)}
${panel(curve, 'Build 123', 570, 118)}
</svg>
`).toMatchFileSnapshot('./snapshots/text-path.svg')
})
