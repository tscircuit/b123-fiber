import { beforeAll, expect, test } from 'vitest'
import { NativeClient } from '../lib/client'
import { BrowserKernel } from '../lib/kernel'
import { meshShape, transformShape, unionShapes } from '../lib/kernel/geometry'
import type { KernelShape } from '../lib/kernel/types'

let kernel: BrowserKernel
beforeAll(async () => { kernel = await BrowserKernel.create() }, 120_000)

const invoke = (name: string, args: unknown[], kwargs = {}): KernelShape => kernel.context.invoke(name, args, kwargs)
const disk = (r = 1) => invoke('Circle', [r])
const slab = (z: number) => transformShape(invoke('Box', [12, 12, 2]), { position: [0, 0, z] })
function check(solid: KernelShape, volume: number, low: number, high: number, tolerance = 5e-7) {
  const mesh = meshShape(solid)
  expect(mesh.valid).toBe(true)
  expect(Math.abs(mesh.volume - volume)).toBeLessThan(tolerance)
  const [min, max] = solid.shape.boundingBox.bounds
  expect(min[2]).toBeCloseTo(low, 6)
  expect(max[2]).toBeCloseTo(high, 6)
}

test('near and far surfaces in each direction, including gaps between solids', () => {
  const target = invoke('Compound', [], { children: [slab(8), slab(-10), slab(4), slab(-3)] })
  const profile = disk()
  for (const [until, z] of [['NEXT', 3], ['LAST', 9], ['PREVIOUS', -2], ['FIRST', -11]] as const) {
    const result = invoke('extrude', [profile, null, null, 'Until.' + until, target])
    check(result, Math.PI * Math.abs(z), Math.min(0, z), Math.max(0, z))
  }
  check(invoke('extrude', [profile], { until: 'NEXT', target, both: true }), 5 * Math.PI, -2, 3)
  check(target, 4 * 12 * 12 * 2, -11, 9)
})

test('keeps the spherical contact face, with the exact integral of the varying depth', () => {
  const target = transformShape(invoke('Sphere', [5]), { position: [0, 0, 8] })
  const profile = disk(3)
  const half = 2 * Math.PI * (5 ** 3 - 4 ** 3) / 3
  for (const [until, sign] of [['NEXT', -1], ['LAST', 1]] as const) {
    const result = invoke('extrude', [profile], { until, target })
    check(result, 8 * 9 * Math.PI + sign * half, 0, sign === 1 ? 13 : 4)
    expect(result.shape.faces.some(face => face.geomType === 'SPHERE')).toBe(true)
  }
  check(target, 500 * Math.PI / 3, 3, 13)
})

test('oblique direction, holes and an internal starting plane', () => {
  const ring = unionShapes([disk(2), disk()], 'SUBTRACT')!
  const value = invoke('extrude', [ring], { dir: [2, 0, 4], target: slab(5), until: 'NEXT' })
  // OCCT approximates the oblique trim curves with splines.
  check(value, 12 * Math.PI, 0, 4, 1e-5)
  expect(value.shape.boundingBox.bounds[1][0]).toBeCloseTo(4, 6)
  check(invoke('extrude', [disk()], { until: 'NEXT', target: slab(0) }), Math.PI, 0, 1)
})

test('the public Solid factory produces a curved BRep that survives a STEP round trip', async () => {
  const client = new NativeClient({ kernel })
  try {
    const circle = await client.construct('Circle', [3])
    const profile = await (await circle.call('faces')).at(0)
    const ball = await client.callStatic('Solid', 'make_sphere', [5])
    const part = await client.callStatic('Solid', 'extrude_until', [profile, ball, [0, 0, 1]])
    const volume = 2 * Math.PI * (5 ** 3 - 4 ** 3) / 3
    expect(part.kind).toBe('Solid')
    expect(await part.get('volume')).toBeCloseTo(volume, 6)
    const step = await client.exportFile(part, 'step')
    const { result } = await client.importFile(step, { filename: 'until.step' })
    expect(result.meshes).toHaveLength(1)
    expect(result.meshes[0].valid).toBe(true)
    expect(result.meshes[0].volume).toBeCloseTo(volume, 5)
  } finally {
    await client.releaseAll()
  }
})

test('the Solid factory accepts named arguments and defaults to NEXT', () => {
  const profile = invoke('Face.make_rect', [2, 3])
  const target = slab(-4)
  const result = invoke('Solid.extrude_until', [], { profile, target, direction: [0, 0, -5] })
  expect(result.kind).toBe('Solid')
  check(result, 18, -3, 0)
  check(invoke('Solid.extrude_until', [profile, target, [0, 0, 1], 'FIRST']), 30, -5, 0)
  expect(() => invoke('Solid.extrude_until', [profile, target])).toThrow(/direction/)
})

test('each face uses its own offset and the target may start on the profile', () => {
  const one = transformShape(disk(), { position: [-2, 0, 0] })
  const two = transformShape(disk(), { position: [2, 0, 1] })
  check(invoke('extrude', [[one, two]], { until: 'NEXT', target: slab(5) }), 7 * Math.PI, 0, 4)
  check(invoke('extrude', [disk()], { until: 'NEXT', target: slab(1) }), 2 * Math.PI, 0, 2)
})

test('builder uses its pending sketch and subtracts through the existing part', () => {
  const result = kernel.render({ version: 1, children: [
    { type: 'BuildPart', props: {}, children: [
      { type: 'Box', props: { length: 8, width: 6, height: 4 }, children: [] },
      { type: 'BuildSketch', props: {}, children: [
        { type: 'Circle', props: { radius: 1 }, children: [] },
      ] },
      { type: 'extrude', props: { until: { $enum: 'Until.NEXT' }, both: true, mode: 'SUBTRACT' }, children: [] },
    ] },
  ] })
  expect(result.meshes[0].valid).toBe(true)
  expect(result.meshes[0].volume).toBeCloseTo(192 - 4 * Math.PI, 6)
})

test('rejects missing limits, misses and incomplete coverage without poisoning a later operation', () => {
  const face = disk()
  const go = (opts: object) => invoke('extrude', [face], { until: 'NEXT', ...opts })
  expect(() => invoke('extrude', [face])).toThrow(/amount or until/)
  expect(() => go({})).toThrow(/target/)
  expect(() => go({ target: face })).toThrow(/solid target/)
  expect(() => go({ target: slab(5), until: 'MIDDLE' })).toThrow(/NEXT/)
  expect(() => go({ target: slab(5), taper: 3 })).toThrow(/taper/)
  expect(() => go({ target: slab(5), dir: [0, 0, 0] })).toThrow(/nonzero/)
  expect(() => go({ target: slab(5), dir: [1, 0, 0] })).toThrow(/parallel/)
  expect(() => go({ target: slab(-5) })).toThrow(/intersection/)
  const partial = transformShape(slab(4), { position: [6, 0, 0] })
  expect(() => go({ target: partial })).toThrow(/entire profile/)
  check(go({ target: slab(4) }), 3 * Math.PI, 0, 3)
  check(invoke('extrude', [face, 5]), 5 * Math.PI, 0, 5)
})

test('XZ sections through the two spherical limits', async () => {
  const balls = [8, -8].map(z => transformShape(invoke('Sphere', [5]), { position: [0, 0, z] }))
  const target = invoke('Compound', [], { children: balls })
  const profile = disk(3)
  const halfSpace = kernel.context.replicad.makeBox([-12, 0, -18], [12, 12, 18])
  const panels = ['NEXT', 'LAST', 'PREVIOUS', 'FIRST'].map((until, i) => {
    const part = invoke('extrude', [profile], { until, target })
    // Use the edges of a real XZ cut, including the spherical contact arcs.
    const cut = part.shape.asShape3D().intersect(halfSpace)
    const section = cut.faces.find(f => f.boundingBox.bounds.every(p => Math.abs(p[1]) < 1e-6))!
    const points = section.outerWire().edges.flatMap(edge => {
      const steps = edge.geomType === 'LINE' ? 1 : 12
      return Array.from({ length: steps }, (_, k) => {
        const { x, z } = edge.pointAt(edge.orientation === 'forward' ? k / steps : 1 - k / steps)
        return [x, -z].map(n => Number((10 * n).toFixed(2))).join(',')
      })
    })
    // The starting vertex of a closed wire is not a geometric invariant.
    const start = points.indexOf([...points].sort()[0])
    const contour = points.slice(start).concat(points.slice(0, start))
    return `  <g transform="translate(${90 + i * 180} 182)">
    <text y="-152" font-size="15" font-weight="600">${until}</text>
    <circle cy="-80" r="50"/><circle cy="80" r="50"/>
    <polygon points="${contour.join(' ')}" fill="#50c9b0" fill-opacity=".8" stroke="#086657" stroke-width="2"/>
    <path d="M-60 0h120" stroke="#475569" stroke-dasharray="4 3"/>
    <path d="M-30 0h60" stroke="#b93d14" stroke-width="4"/>
  </g>`
  })
  await expect(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 354" font-family="sans-serif" text-anchor="middle" fill="#16304c">
  <title>Extrusion through spherical targets, XZ sections</title>
  <style>circle { fill: #e4ebf5; stroke: #90a6c2; }</style>
  <rect width="720" height="354" fill="#fff"/>
${panels.join('\n')}
  <text x="360" y="340" font-size="13">Green = extrusion  &#160; | &#160;  Blue = target  &#160; | &#160;  Orange = starting profile</text>
</svg>
`).toMatchFileSnapshot('./snapshots/extrude-until.svg')
})
