import { beforeAll, expect, test } from 'vitest'
import { NativeClient } from '../lib/client'
import { BrowserKernel } from '../lib/kernel'
import { meshShape, transformShape } from '../lib/kernel/geometry'
import { shapeValue, type KernelShape } from '../lib/kernel/types'
import type { PlanNode, WireValue } from '../lib/types'

let kernel: BrowserKernel
beforeAll(async () => { kernel = await BrowserKernel.create() }, 120_000)

const invoke = (name: string, args: any[], kwargs: Record<string, any> = {}): KernelShape =>
  kernel.context.invoke(name, args, kwargs)
const sweep = (sections: KernelShape | KernelShape[], path: KernelShape | KernelShape[], kwargs = {}) =>
  invoke('sweep', [sections, path], kwargs)
const line = (start = [0, 0, 0], end = [0, 0, 10]) => invoke('Edge.make_line', [start, end])
const arc = () => invoke('Edge.make_three_point_arc', [[0, 0, 0], [10 - 5 * Math.SQRT2, 0, 5 * Math.SQRT2], [10, 0, 10]])
const disk = (radius: number, z = 0) => transformShape(invoke('Circle', [radius]), { position: [0, 0, z] })
const rectangle = () => invoke('Rectangle', [4, 2])
const guide = () => line([4, 0, 0], [0, 4, 10])

function verify(result: KernelShape, volume: number, tolerance = 1e-6) {
  const mesh = meshShape(result)
  expect(mesh.valid).toBe(true)
  expect(mesh.indices.length).toBeGreaterThan(0)
  expect(Math.abs(mesh.volume - volume)).toBeLessThan(tolerance)
}

function cap(part: KernelShape, z: number) {
  const face = part.shape.faces.find(f => f.geomType === 'PLANE' && Math.abs(f.center.z - z) < 1e-6)
  if (!face) throw new Error(`Missing end face at z=${z}`)
  return face
}

test('interpolates sections in one solid, including an interior station', () => {
  const first = disk(1), last = disk(2, 10), path = line()
  const taper = invoke('sweep', [[first, last], path, true])
  verify(taper, 70 * Math.PI / 3)
  expect(taper.shape.faces.some(face => face.geomType === 'CONE')).toBe(true)
  expect(kernel.context.replicad.measureArea(cap(taper, 10))).toBeCloseTo(4 * Math.PI, 6)

  // r(t) = 1 + 7t - 6t² through radii 1, 3, 2. Integrate pi*r(t)^2 over height 10.
  const profiles = [first, disk(3, 5), last]
  verify(sweep(profiles, path, { multisection: true }), 196 * Math.PI / 3)
  verify(invoke('Solid.sweep_multi', [], { profiles, path }), 196 * Math.PI / 3)
})

test('a fixed normal holds the cap horizontal on a quarter circle', () => {
  const profile = rectangle(), path = arc()
  const free = sweep(profile, path)
  const fixed = invoke('sweep', [profile, path, false, false, 'TRANSFORMED', [0, 0, 8]])
  // For a rotating section use the arc length. For parallel sections use the vertical rise.
  verify(free, 40 * Math.PI)
  verify(fixed, 80)
  expect(Math.abs(cap(free, 10).normalAt().x)).toBeCloseTo(1, 6)
  expect(Math.abs(cap(fixed, 10).normalAt().z)).toBeCloseTo(1, 6)
  verify(invoke('Solid.sweep', [profile, path], { mode: kernel.context.invoke('Vector', [0, 0, 2]) }), 80)
})

test('guide twists the long side through a quarter turn, for both edge and wire input', () => {
  const profile = rectangle(), path = line(), rail = guide()
  const wire = invoke('Wire.make_wire', [[rail]])
  for (const part of [sweep(profile, path, { binormal: rail }),
    invoke('sweep', [profile, path, false, false, 'TRANSFORMED', null, wire]),
    invoke('Solid.sweep', [profile, path], { mode: wire })]) {
    // OCCT approximates the varying rotation with B-spline surfaces.
    verify(part, 80, 0.02)
    expect(cap(part, 0).boundingBox.width).toBeCloseTo(4, 4)
    expect(cap(part, 10).boundingBox.width).toBeCloseTo(2, 4)
    expect(cap(part, 10).boundingBox.height).toBeCloseTo(4, 4)
  }
  verify(sweep(profile, path), 80)
})

test('uses all path edges and cuts the swept inner contour', () => {
  const R = kernel.context.replicad
  const outer = R.sketchCircle(2).wire, inner = R.sketchCircle(1).wire
  const ring = shapeValue(R.makeFace(outer, [inner]))
  const path = [line([0, 0, 0], [0, 0, 3]), line([0, 0, 3])]
  verify(sweep(ring, path, { normal: [0, 0, 1] }), 30 * Math.PI)
  verify(invoke('Solid.sweep', [shapeValue(outer), line(), [shapeValue(inner)]]), 30 * Math.PI)
  expect(() => sweep([ring, disk(3, 10)], path, { multisection: true })).toThrow(/Holes/)
  verify(sweep(ring, path), 30 * Math.PI)
})

test('accepts builder children and round-tripped vector and edge expressions', () => {
  const node = (type: string, props: Record<string, WireValue> = {}, children: PlanNode[] = []): PlanNode =>
    ({ type, props, children })
  const path = node('Line', { args: [[0, 0, 0], [0, 0, 10]] })
  const taper = node('sweep', { multisection: true }, [
    node('Circle', { radius: 1 }), node('Circle', { radius: 2, position: [0, 0, 10] }), path,
  ])
  const output = kernel.render({ version: 1, children: [taper] })
  expect(output.meshes[0].valid).toBe(true)
  expect(output.meshes[0].volume).toBeCloseTo(70 * Math.PI / 3, 6)
  const part = kernel.decode({ $call: 'Solid.sweep', kwargs: {
    section: { $call: 'Rectangle', args: [4, 2] },
    path: { $call: 'Edge.make_line', args: [[0, 0, 0], [0, 0, 10]] },
    mode: { $call: 'Vector', args: [0, 0, 1] },
  } })
  verify(part, 80)
})

test('reports malformed sweeps before consuming user-owned shapes', () => {
  const profile = disk(1), path = line()
  expect(() => invoke('sweep', [], { multisection: true })).toThrow(/profile and a path/)
  expect(() => sweep(profile, path, { multisection: true })).toThrow(/at least two/)
  expect(() => sweep(profile, path, { normal: [0, 0, 0] })).toThrow(/nonzero/)
  expect(() => sweep(profile, path, { normal: [Infinity, 0, 1] })).toThrow(/finite/)
  expect(() => sweep(profile, path, { binormal: profile })).toThrow(/binormal/)
  expect(() => sweep(profile, path, { binormal: line() })).toThrow(/binormal/)
  expect(() => sweep(profile, path, { normal: [1, 0, 0] })).toThrow(/sweep/)
  expect(() => sweep(profile, path, { binormal: guide(), normal: [0, 1, 0] })).toThrow(/either/)
  expect(() => sweep(profile, path, { transition: 'BROKEN' })).toThrow(/transition/)
  expect(() => sweep(profile, [path, guide()])).toThrow(/Disconnected/)
  expect(() => invoke('sweep', [profile, [path, 1]])).toThrow(/path/)
  expect(() => sweep(invoke('Box', [1, 1, 1]), path)).toThrow(/sections/)
  verify(sweep(profile, path), 10 * Math.PI)
})

test('the public Solid factory returns a guided BRep that survives STEP export', async () => {
  const client = new NativeClient({ kernel })
  try {
    const profile = await client.construct('Rectangle', [4, 2])
    const path = await client.callStatic('Edge', 'make_line', [[0, 0, 0], [0, 0, 10]])
    const rail = await client.callStatic('Edge', 'make_line', [[4, 0, 0], [0, 4, 10]])
    const section = await (await profile.call('faces')).at(0)
    const body = await client.callStatic('Solid', 'sweep', [], { section, path, mode: rail })
    expect(body.kind).toBe('Solid')
    expect(Math.abs(await body.get('volume') - 80)).toBeLessThan(0.02)
    const step = await client.exportFile(body, 'step')
    const { result } = await client.importFile(step, { filename: 'guided.step' })
    expect(result.meshes).toHaveLength(1)
    expect(result.meshes[0].valid).toBe(true)
    expect(Math.abs(result.meshes[0].volume - 80)).toBeLessThan(0.02)
  } finally { await client.releaseAll() }
})

test('the same guided operation works on multiple profiles and on uncapped shells', () => {
  const path = line(), first = rectangle()
  const last = transformShape(first, { position: [0, 0, 10], rotation: 90 })
  const profiles = [first, last]
  const part = sweep(profiles, path, { multisection: true, binormal: guide() })
  verify(part, 80, 0.02)
  expect(cap(part, 10).boundingBox.width).toBeCloseTo(2, 4)
  const shell = invoke('Solid.sweep_multi', [profiles, path, false, false, guide()])
  expect(shell.kind).toBe('Shell')
  expect(shell.shape).toBeInstanceOf(kernel.context.replicad.Shell)
  expect(shell.shape.faces.length).toBe(part.shape.faces.length - 2)
  expect(meshShape(shell).valid).toBe(true)
})

test('keeps separate solids and honors sharp transitions on connected paths', () => {
  const profile = rectangle(), joint = line([0, 0, 10], [10, 0, 10])
  verify(sweep(profile, [line(), joint], { transition: 'RIGHT' }), 160)
  const left = transformShape(profile, { position: [-4, 0, 0] })
  const right = transformShape(profile, { position: [4, 0, 0] })
  verify(sweep([left, right], line()), 160)
})

test('BRep section views distinguish interpolation, fixed frames and guide rotation', async () => {
  const R = kernel.context.replicad
  const taper = sweep([disk(1), disk(3, 5), disk(2, 10)], line(), { multisection: true })
  const bend = sweep(rectangle(), arc())
  const parallel = sweep(rectangle(), arc(), { normal: [0, 0, 1] })
  const twisted = sweep(rectangle(), line(), { binormal: guide() })

  // Intersect actual solids. The XZ panels use the plane y=0. The twist uses three XY cuts.
  function outline(part: KernelShape, scale: number, height?: number) {
    const axis = height === undefined ? 1 : 2
    const low: [number, number, number] = [-20, -20, -20]
    low[axis] = height ?? 0
    const half = R.makeBox(low, [20, 20, 20])
    const cut = part.shape.asShape3D().intersect(half)
    const section = cut.faces.find(f => f.boundingBox.bounds.every(p => Math.abs(p[axis] - low[axis]) < 1e-5))!
    const points = section.outerWire().edges.flatMap(edge => {
      const n = edge.geomType === 'LINE' ? 1 : 24
      return Array.from({ length: n }, (_, i) => {
        const p = edge.pointAt(edge.orientation === 'forward' ? i / n : 1 - i / n)
        return [p.x, -(axis === 1 ? p.z : p.y)].map(x => Number((x * scale).toFixed(2))).join(',')
      })
    })
    const start = points.indexOf([...points].sort()[0])
    return points.slice(start).concat(points.slice(0, start)).join(' ')
  }
  const slices = [0, 5, 10].map((z, i) => {
    const pts = z === 5 ? outline(twisted, 14, z) : cap(twisted, z).outerWire().edges.map(e => {
      const p = e.orientation === 'forward' ? e.startPoint : e.endPoint
      return [p.x, -p.y].map(x => Number((x * 14).toFixed(2))).join(',')
    }).join(' ')
    return `  <g transform="translate(658 ${225 - i * 78})">
    <polygon points="${pts}" class="body"/>
    <text x="64" y="5" font-size="13">z = ${z}</text>
  </g>`
  })
  await expect(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 810 300" font-family="sans-serif" text-anchor="middle" fill="#192f47">
  <title>OpenCascade cross sections of three sweeps</title>
  <style>.body {fill:#86dbc7;stroke:#135f57;stroke-width:1.8} .ref {fill:#f4be71;fill-opacity:.6;stroke:#b66317;stroke-width:1.8}</style>
  <rect width="810" height="300" fill="white"/>
  <path d="M247 12v276M563 12v276" stroke="#c7d3e1"/>
  <g font-size="16" font-weight="600">
    <text x="124" y="31">Three stations</text>
    <text x="405" y="31">Fixed normal</text>
    <text x="685" y="31">Auxiliary guide</text>
  </g>
  <polygon class="body" transform="translate(124 238)" points="${outline(taper, 17)}"/>
  <g transform="translate(335 241)">
    <polygon class="ref" points="${outline(bend, 14)}"/>
    <polygon class="body" fill-opacity=".72" points="${outline(parallel, 14)}"/>
  </g>
${slices.join('\n')}
  <g font-size="13">
    <text x="124" y="278">XZ · radii 1, 3, 2</text>
    <text x="405" y="278">XZ · fixed (teal) over moving (orange)</text>
    <text x="685" y="278">XY · 90° twist</text>
  </g>
</svg>
`).toMatchFileSnapshot('./snapshots/sweep-sections.svg')
})
