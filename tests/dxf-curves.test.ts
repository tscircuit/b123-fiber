import { beforeAll, describe, expect, it } from 'vitest'
import { NativeClient } from '../lib/client'
import { BrowserKernel } from '../lib/kernel'

let client: NativeClient
beforeAll(async () => {
  client = new NativeClient({ kernel: await BrowserKernel.create() })
}, 30000)

const read = (groups: (number | string)[]) => client.importFile(
  new Blob([[0, 'SECTION', 2, 'ENTITIES', ...groups, 0, 'ENDSEC', 0, 'EOF', ''].join('\n')]),
  { format: 'dxf' },
)
type Vertex = [number, number, number?]
function polyline(points: Vertex[], flags = 0, elevation = 0) {
  return read([
    0, 'POLYLINE', 8, 'Outline', 66, 1, 10, 0, 20, 0, 30, elevation, 70, flags,
    ...points.flatMap(([x, y, bulge = 0]) => [0, 'VERTEX', 10, x, 20, y, 30, 0, 42, bulge]),
    0, 'SEQEND',
  ])
}
async function lengthOf(file: Awaited<ReturnType<typeof read>>) {
  const wires = Array.isArray(file.value) ? file.value : [file.value]
  expect(wires).toHaveLength(1)
  return wires[0].get('length')
}
function entity(text: string, kind: string) {
  const lines = text.trim().split(/\r?\n/)
  const at = lines.findIndex((v, i) => i % 2 === 0 && v === '0' && lines[i + 1] === kind)
  expect(at).toBeGreaterThan(-1)
  const fields = new Map<number, string>()
  for (let i = at + 2; i < lines.length && lines[i] !== '0'; i += 2) fields.set(Number(lines[i]), lines[i + 1])
  return fields
}

describe('circular DXF outlines', () => {
  it.each([0.25, -0.25, 1, -1, 2, -2])('keeps a signed legacy bulge of %s and the following straight edge', async b => {
    const wire = await polyline([[0, 0, b], [4, 0], [6, 0, 7]])
    const radius = (1 + b * b) / Math.abs(b)
    expect(await lengthOf(wire)).toBeCloseTo(4 * Math.atan(Math.abs(b)) * radius + 2, 6)
    const bounds = wire.result.bounds!
    expect(bounds.min[1]).toBeCloseTo(Math.min(0, -2 * b), 4)
    expect(bounds.max[1]).toBeCloseTo(Math.max(0, -2 * b), 4)
    const file = await client.exportFile(wire.value, 'dxf')
    const text = await file.text()
    expect(text.match(/^ARC$/gm)).toHaveLength(1)
    expect(text.match(/^LINE$/gm)).toHaveLength(1)
    const arc = entity(text, 'ARC')
    expect(Number(arc.get(40))).toBeCloseTo(radius, 8)
    const span = (Number(arc.get(51)) - Number(arc.get(50)) + 360) % 360
    expect(span).toBeCloseTo(4 * Math.atan(Math.abs(b)) * 180 / Math.PI, 6)
    const restored = await client.importFile(file, { format: 'dxf' })
    expect(restored.result.bounds!.min[1]).toBeCloseTo(bounds.min[1], 4)
    expect(restored.result.bounds!.max[1]).toBeCloseTo(bounds.max[1], 4)
  })

  it('applies the final bulge to the closing edge, including a two-arc ring', async () => {
    const wire = await polyline([[0, 0, 1], [4, 0, 1]], 1, 7)
    expect(await lengthOf(wire)).toBeCloseTo(4 * Math.PI, 6)
    expect(wire.result.bounds!.min[2]).toBeCloseTo(7, 5)
    const dxf = await (await client.exportFile(wire.value, 'dxf')).text()
    expect(dxf.match(/^ARC$/gm)).toHaveLength(2)
    expect(entity(dxf, 'ARC').get(8)).toBe('Outline')
  })

  it('preserves the radius of a shallow oblique arc', async () => {
    const wire = await polyline([[1, 2, -0.001], [21, 26]])
    const text = await (await client.exportFile(wire.value, 'dxf')).text()
    expect(Number(entity(text, 'ARC').get(40))).toBeCloseTo(Math.hypot(20, 24) * 1000.001 / 4, 8)
  })

  it('keeps the explicit vertices of a straight 3D polyline', async () => {
    const wire = await read([
      0, 'POLYLINE', 70, 8, 30, 9,
      0, 'VERTEX', 10, 1, 20, 1, 30, 2, 0, 'VERTEX', 10, 1, 20, 4, 30, 6, 0, 'SEQEND',
    ])
    expect(await lengthOf(wire)).toBeCloseTo(5, 6)
  })

  it('skips an explicitly repeated closing vertex', async () => {
    const wire = await polyline([[0, 0], [4, 0, 1], [0, 0]], 1)
    expect(await lengthOf(wire)).toBeCloseTo(4 + 2 * Math.PI, 6)
  })

  it('does not flatten an ellipse into a circle', async () => {
    const oval = await read([0, 'ELLIPSE', 10, 0, 20, 0, 11, 5, 21, 0, 31, 0, 40, 0.4])
    const text = await (await client.exportFile(oval.value, 'dxf')).text()
    expect(text).toContain('LWPOLYLINE')
    expect(text).not.toContain('CIRCLE')
  })

  it('rejects invalid bulge geometry', async () => {
    await expect(polyline([[0, 0, NaN], [2, 0]])).rejects.toThrow(/vertex/)
    await expect(polyline([[0, 0, 1], [0, 0]])).rejects.toThrow(/distinct/)
  })

  it('does not reinterpret a 3D polyline bulge as a flat curve', async () => {
    await expect(polyline([[0, 0, 1], [4, 0]], 8)).rejects.toThrow(/3D|2D/)
  })

  it('keeps a circular cutout analytic across two transfers', async () => {
    const source = await read([0, 'CIRCLE', 8, 'Cutout', 10, -2, 20, 3.25, 30, 5, 40, 1.75])
    const file = await client.exportFile(source.value, 'dxf')
    const text = await file.text()
    expect(text).not.toContain('LWPOLYLINE')
    const fields = entity(text, 'CIRCLE')
    expect(fields.get(8)).toBe('Cutout')
    expect([10, 20, 30, 40].map(i => Number(fields.get(i)))).toEqual([-2, 3.25, 5, 1.75])
    const restored = await client.importFile(file, { format: 'dxf' })
    expect(await lengthOf(restored)).toBeCloseTo(3.5 * Math.PI, 6)
  })

  it.each([[315, 45, 90], [30, 345, 315]])('keeps the DXF arc from %s to %s degrees', async (start, end, span) => {
    const arc = await read([0, 'ARC', 8, 'Edge', 10, 1, 20, 2, 30, 0, 40, 6, 50, start, 51, end])
    const file = await client.exportFile(arc.value, 'dxf')
    const fields = entity(await file.text(), 'ARC')
    expect(Number(fields.get(50))).toBeCloseTo(start, 6)
    expect(Number(fields.get(51))).toBeCloseTo(end, 6)
    const restored = await client.importFile(file, { format: 'dxf' })
    expect(await lengthOf(restored)).toBeCloseTo(6 * Math.PI * span / 180, 6)
  })
})
