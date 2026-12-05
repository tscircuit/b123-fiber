import { beforeAll, describe, expect, test } from 'vitest'
import { initializeOpenCascade } from '../lib/kernel/runtime'
import { isEmptyShape, meshShape, registerGeometry, transformShape, unionShapes } from '../lib/kernel/geometry'
import type { KernelContext, KernelShape } from '../lib/kernel/types'

let context: KernelContext
beforeAll(async () => {
  const runtime = await initializeOpenCascade()
  context = { ...runtime, handlers: {}, references: new Map(), builders: [], current() { return this.builders.at(-1) }, invoke(name, args = [], kwargs = {}) { return this.handlers[name](args, kwargs, this) }, decode(value) { return value }, encode(value) { return value }, render() { throw new Error('Not required by geometry handlers') }, evaluatePlan() { throw new Error('Not required by geometry handlers') } }
  context.handlers = registerGeometry(context)
}, 120_000)
describe('browser OpenCascade geometry', () => {
  test('meshes analytic solids with exact BRep volume', () => {
    for (const [name, args, expected] of [ ['Box', [2,3,4], 24], ['Cylinder',[2,3],12*Math.PI], ['Cone',[2,1,3],7*Math.PI], ['Sphere',[2],32*Math.PI/3], ['Torus',[4,1],8*Math.PI*Math.PI] ] as const) {
      const value = context.invoke(name, [...args]) as KernelShape
      const mesh = meshShape(value)
      expect(mesh.volume, name).toBeCloseTo(expected, 7)
      expect(mesh.valid, name).toBe(true)
      expect(mesh.indices.length, name).toBeGreaterThan(0)
      expect(mesh.edges.every(edge => edge.length >= 6), name).toBe(true)
    }
  })
  test('performs BRep subtraction rather than changing mesh buffers', () => {
    const box = context.invoke('Box', [8,6,4]), hole = context.invoke('Cylinder', [1,8])
    const result = unionShapes([box,hole], 'SUBTRACT')!
    const mesh = meshShape(result)
    expect(mesh.volume).toBeCloseTo(192 - 4*Math.PI, 7)
    expect(mesh.valid).toBe(true)
  })
  test('preserves empty boolean identities and disjoint intersections',()=>{
    const box=context.invoke('Box',[2,3,4]), other=transformShape(box,{position:[20,0,0]})
    expect(unionShapes([box,other],'INTERSECT')).toBeNull()
    expect(unionShapes([box,box],'SUBTRACT')).toBeNull()
    const empty={__cadShape:true as const,shape:context.replicad.makeCompound([]),kind:'Compound'}
    expect(isEmptyShape(empty)).toBe(true)
    expect(unionShapes([empty,box],'SUBTRACT')).toBeNull()
    expect(unionShapes([empty,box],'INTERSECT')).toBeNull()
    expect(meshShape(unionShapes([empty,box],'ADD')!).volume).toBeCloseTo(24,7)
    expect(meshShape(unionShapes([box,empty],'SUBTRACT')!).volume).toBeCloseTo(24,7)
  })
  test('boolean assembly results retain their new BRep instead of stale children',()=>{
    const box=context.invoke('Box',[8,6,4]),hole=context.invoke('Cylinder',[1,8])
    const assembly=context.invoke('Compound',[],{children:[box]})
    const result=unionShapes([assembly,hole],'SUBTRACT')!
    expect(result.children).toBeUndefined()
    expect(meshShape(result).volume).toBeCloseTo(192-4*Math.PI,7)
    expect(box.shape.isNull).toBe(false)
  })
  test('extrudes a face in its native plane and applies edge fillets', () => {
    const face = { __cadShape: true as const, shape: context.replicad.sketchCircle(2).face(), kind: 'Circle' }
    const solid = context.invoke('extrude', [], {to_extrude:face,amount:3})
    expect(meshShape(solid).volume).toBeCloseTo(12*Math.PI, 7)
    context.builders.push({kind:'BuildPart',shape:context.invoke('Box',[10,8,6]),pending:[],plane:null,locations:[]})
    const filleted = context.invoke('fillet', [], {radius:1})
    expect(meshShape(filleted).volume).toBeLessThan(480)
    expect(meshShape(filleted).valid).toBe(true)
    context.builders.pop()
  })
  test('offsets planar faces and makes a genuine swept trace', () => {
    const face={__cadShape:true as const,shape:context.replicad.sketchRectangle(10,6).face(),kind:'Rectangle'}
    const offset=context.invoke('offset',[],{objects:face,amount:1,kind:'INTERSECTION'})[0]
    expect(meshShape(offset).area).toBeCloseTo(96,7)
    const line={__cadShape:true as const,shape:context.replicad.makeLine([0,0,0],[10,0,0]),kind:'Line'}
    const traced=context.invoke('trace',[],{lines:line,line_width:2})
    expect(meshShape(traced).area).toBeCloseTo(20,7)
    expect(meshShape(traced).valid).toBe(true)
  })
  test('constructs exact convex hulls from straight topology',()=>{
    const points=[[0,0,0],[4,0,0],[4,3,0],[0,3,0],[1,1,0]] as [number,number,number][]
    const edges=points.slice(1).map((point,index)=>({__cadShape:true as const,shape:context.replicad.makeLine(points[index],point),kind:'Edge'}))
    const hull=context.invoke('make_hull',[],{edges})
    expect(meshShape(hull).area).toBeCloseTo(12,7)
    expect(meshShape(hull).valid).toBe(true)
  })
  test('builds oriented convex polyhedra with native tetrahedron and cube volumes',()=>{
    const tetrahedron=context.invoke('ConvexPolyhedron',[],{points:[[0,0,0],[1,0,0],[0,1,0],[0,0,1]]})
    expect(meshShape(tetrahedron).volume).toBeCloseTo(1/6,7)
    expect(meshShape(tetrahedron).valid).toBe(true)
    for(const coordinate of tetrahedron.shape.boundingBox.bounds[0])expect(coordinate).toBeCloseTo(0,12)
    const points=[0,1].flatMap(x=>[0,1].flatMap(y=>[0,1].map(z=>[x,y,z])))
    const cube=context.invoke('ConvexPolyhedron',[],{points:[...points,[.5,.5,.5],[.5,.5,0]]})
    expect(meshShape(cube).volume).toBeCloseTo(1,7)
    expect(meshShape(cube).valid).toBe(true)
    expect(()=>context.invoke('ConvexPolyhedron',[],{points:[[0,0],[1,0],[1,1],[0,1]]})).toThrow(/three dimensions/)
  })
  test('base objects wrap retained topology without consuming original shapes',()=>{
    const box=context.invoke('Box',[2,3,4])
    const object=context.invoke('BasePartObject',[],{part:box,align:['MIN','MIN','MIN']})
    expect(meshShape(object).volume).toBeCloseTo(24,7)
    expect(object.shape.boundingBox.bounds[0].every((v:number)=>Math.abs(v)<1e-7)).toBe(true)
    expect(meshShape(box).volume).toBeCloseTo(24,7)
    const edge={__cadShape:true as const,shape:context.replicad.makeLine([0,0,0],[1,0,0]),kind:'Edge'}
    expect(context.invoke('BaseEdgeObject',[],{curve:edge}).shape.isSame(edge.shape)).toBe(true)
  })
  test('normalizes extrusion directions and honors the uniform scaling center',()=>{
    const face={__cadShape:true as const,shape:context.replicad.sketchCircle(2).face(),kind:'Face'}
    const extruded=context.invoke('extrude',[],{to_extrude:face,amount:3,dir:[0,0,2]})
    expect(meshShape(extruded).volume).toBeCloseTo(12*Math.PI,7)
    expect(extruded.shape.boundingBox.depth).toBeCloseTo(3,7)
    expect(()=>context.invoke('extrude',[],{to_extrude:face,amount:3,dir:[0,0,0]})).toThrow(/nonzero/)
    const box=context.invoke('Box',[2,3,4]),scaled=context.invoke('scale',[],{objects:box,by:2,about:[10,0,0]})[0]
    expect(meshShape(scaled).volume).toBeCloseTo(192,7)
    expect(scaled.shape.boundingBox.center[0]).toBeCloseTo(-10,7)
    expect(()=>context.invoke('sweep',[],{multisection:true})).toThrow(/not yet available/)
    expect(()=>context.invoke('sweep',[],{normal:[0,0,1]})).toThrow(/not yet available/)
  })
  test('uses canonical positional hole depth and countersink angle',()=>{
    const sink=context.invoke('CounterSinkHole',[1,2,8,90])
    expect(meshShape(sink).volume).toBeCloseTo(28*Math.PI/3,6)
    const bore=context.invoke('CounterBoreHole',[1,2,2,8])
    expect(meshShape(bore).volume).toBeCloseTo(14*Math.PI,6)
    expect(()=>context.invoke('Hole',[1])).toThrow(/depth must be provided/)
  })

  test('projects nonparallel faces, curves, vertices and 3D target surfaces accurately', () => {
    const r = context.replicad
    // Tilted circle (radius 2, rotated 60 deg around X) projected onto XY -> ellipse of semi-axes 2 and 1 (area = 2*pi)
    const tiltedCircle = { __cadShape: true as const, shape: r.sketchCircle(2).face().rotate(60, [0, 0, 0], [1, 0, 0]).translate([0, 0, 8]), kind: 'Face' }
    const projectedEllipse = context.invoke('project', [], { objects: tiltedCircle, workplane: 'XY' })[0] as KernelShape
    const ellipseMesh = meshShape(projectedEllipse)
    expect(ellipseMesh.valid).toBe(true)
    expect(ellipseMesh.area).toBeCloseTo(2 * Math.PI, 5)
    expect(projectedEllipse.shape.boundingBox.bounds[0][2]).toBeCloseTo(0, 6)
    expect(projectedEllipse.shape.boundingBox.bounds[1][2]).toBeCloseTo(0, 6)

    // Edge-on perpendicular face must fail explicitly
    const verticalFace = { __cadShape: true as const, shape: r.makePolygon([[0, 0, 0], [4, 0, 0], [4, 0, 3], [0, 0, 3]]), kind: 'Face' }
    expect(() => context.invoke('project', [], { objects: verticalFace, workplane: 'XY' })).toThrow(/perpendicular/)

    // Projecting a 3D tilted wire and vertex onto XY
    const spaceEdge = { __cadShape: true as const, shape: r.makeLine([1, 2, 5], [4, 6, 9]), kind: 'Edge' }
    const flatEdge = context.invoke('project', [], { objects: spaceEdge, workplane: 'XY' })[0] as KernelShape
    expect((flatEdge.shape as any).length).toBeCloseTo(5, 6)
    const vtx = context.invoke('Vertex', [[3, -4, 12]])
    const flatVtx = context.invoke('project', [], { objects: vtx, workplane: 'XY' })[0] as KernelShape
    expect((flatVtx.shape as any).asTuple()).toEqual([3, -4, 0])

    // Projecting a planar face onto a curved 3D Cylinder target
    const targetCyl = context.invoke('Cylinder', [5, 20])
    const stampFace = { __cadShape: true as const, shape: r.sketchCircle(1.5).face().rotate(90, [0, 0, 0], [1, 0, 0]).translate([0, -10, 0]), kind: 'Face' }
    const wrappedFaces = context.invoke('project', [], { objects: stampFace, workplane: new r.Plane([0, -10, 0], [1, 0, 0], [0, 1, 0]), target: targetCyl }) as KernelShape[]
    expect(wrappedFaces.length).toBeGreaterThanOrEqual(1)
    expect(wrappedFaces.every(f => meshShape(f).valid && meshShape(f).area > Math.PI * 2.2)).toBe(true)
  })

  test('computes exact curved tangent convex hulls for circles and mixed edges', () => {
    const r = context.replicad
    // Stadium hull of two r=2 circles 10mm apart: area = pi*r^2 + 2*r*L = 4*pi + 40
    const c1 = { __cadShape: true as const, shape: r.makeCircle(2, [0, 0, 0], [0, 0, 1]), kind: 'Edge' }
    const c2 = { __cadShape: true as const, shape: r.makeCircle(2, [10, 0, 0], [0, 0, 1]), kind: 'Edge' }
    const stadium = context.invoke('make_hull', [], { edges: [c1, c2] }) as KernelShape
    const stadiumMesh = meshShape(stadium)
    expect(stadiumMesh.valid).toBe(true)
    expect(stadiumMesh.area).toBeCloseTo(4 * Math.PI + 40, 3)

    // Unequal circles (r1=3 at x=0, r2=1 at x=8): exact tangent trapezoid + two circular sectors
    const big = { __cadShape: true as const, shape: r.makeCircle(3, [0, 0, 0], [0, 0, 1]), kind: 'Edge' }
    const small = { __cadShape: true as const, shape: r.makeCircle(1, [8, 0, 0], [0, 0, 1]), kind: 'Edge' }
    const d = 8, alpha = Math.acos((3 - 1) / d)
    const expectedTeardrop = (Math.PI - alpha) * 9 + alpha * 1 + (3 + 1) * d * Math.sin(alpha)
    const teardrop = context.invoke('make_hull', [], { edges: [big, small] }) as KernelShape
    expect(meshShape(teardrop).valid).toBe(true)
    expect(meshShape(teardrop).area).toBeCloseTo(expectedTeardrop, 2)
  })

  test('rounds curved three-edge neighborhoods and forms curved sheet-metal brake paths', () => {
    const r = context.replicad
    // Planar face with two curved side arcs meeting a straight right end edge at x=6
    const bottomArc = r.makeThreePointArc([0, -2, 0], [3, -1.6, 0], [6, -1.5, 0])
    const endEdge = r.makeLine([6, -1.5, 0], [6, 1.5, 0])
    const topArc = r.makeThreePointArc([6, 1.5, 0], [3, 1.6, 0], [0, 2, 0])
    const leftEdge = r.makeLine([0, 2, 0], [0, -2, 0])
    const curvedTab = { __cadShape: true as const, shape: r.makeFace(r.assembleWire([bottomArc, endEdge, topArc, leftEdge])), kind: 'Face' }
    const originalArea = meshShape(curvedTab).area
    const rightEnd = curvedTab.shape.edges.find((e: any) => Math.abs(e.startPoint.x - 6) < 1e-6 && Math.abs(e.endPoint.x - 6) < 1e-6)!
    const selectedEdge = Object.assign({ __cadShape: true as const, shape: rightEnd, kind: 'Edge' }, { owner: curvedTab })

    const convexRounded = context.invoke('full_round', [selectedEdge, false, 80]) as KernelShape
    const concaveRounded = context.invoke('full_round', [selectedEdge, true, 80]) as KernelShape
    expect(meshShape(convexRounded).valid).toBe(true)
    expect(meshShape(concaveRounded).valid).toBe(true)
    expect(meshShape(convexRounded).area).toBeLessThan(originalArea)
    expect(meshShape(concaveRounded).area).toBeLessThan(meshShape(convexRounded).area)

    // Curved brake-formed path: straight 10mm + 90-deg bend (R=3, offset LEFT t=1 -> inner R=2..3? check: tangent +X, normal +Z -> left is +Y, center at (10,3) turns CCW so Roff = 3 - 1 = 2) + straight 10mm
    const seg1 = r.makeLine([0, 0, 0], [10, 0, 0])
    const bend = r.makeThreePointArc([10, 0, 0], [10 + 3 * Math.SQRT1_2, 3 - 3 * Math.SQRT1_2, 0], [13, 3, 0])
    const seg2 = r.makeLine([13, 3, 0], [13, 13, 0])
    const pathWire = { __cadShape: true as const, shape: r.assembleWire([seg1, bend, seg2]), kind: 'Wire' }
    const formed = context.invoke('make_brake_formed', [1, 5, pathWire, 'LEFT', 'ARC']) as KernelShape
    const formedMesh = meshShape(formed)
    expect(formedMesh.valid).toBe(true)
    // Exact volume: (10*1 + pi/4*(3^2 - 2^2) + 10*1) * 5 = (20 + 5*pi/4) * 5
    expect(formedMesh.volume).toBeCloseTo((20 + 5 * Math.PI / 4) * 5, 2)
  })

  test('packs multiple shapes into a compact non-overlapping 2D layout and aligns Z when requested', () => {
    const parts = [
      context.invoke('Box', [6, 6, 4]),
      context.invoke('Box', [5, 5, 2]),
      context.invoke('Box', [4, 4, 6]),
      context.invoke('Box', [4, 3, 2]),
      context.invoke('Box', [3, 3, 8]),
      context.invoke('Box', [3, 2, 2]),
    ] as KernelShape[]
    const packed = context.invoke('pack', [parts, 2, true]) as KernelShape[]
    expect(packed).toHaveLength(6)
    const boxes = packed.map(p => p.shape.boundingBox.bounds)
    // align_z=true puts every part's bottom at Z=0
    for (const [min] of boxes) expect(min[2]).toBeCloseTo(0, 7)
    // Pairwise XY separation is at least padding (within floating-point tolerance)
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const sepX = Math.max(boxes[i][0][0] - boxes[j][1][0], boxes[j][0][0] - boxes[i][1][0])
        const sepY = Math.max(boxes[i][0][1] - boxes[j][1][1], boxes[j][0][1] - boxes[i][1][1])
        expect(Math.max(sepX, sepY)).toBeGreaterThanOrEqual(2 - 1e-6)
      }
    }
    // 2D bin packing spans both X and Y instead of a 1D row (row width would be 25 + 10 = 35)
    const totalMaxX = Math.max(...boxes.map(b => b[1][0]))
    const totalMaxY = Math.max(...boxes.map(b => b[1][1]))
    expect(totalMaxX).toBeLessThan(22)
    expect(totalMaxY).toBeGreaterThan(6)
  })
})
