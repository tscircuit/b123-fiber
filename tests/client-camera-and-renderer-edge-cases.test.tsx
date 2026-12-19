import { useEffect } from "react"
import * as THREE from "three"
import { describe, expect, it, vi } from "vitest"
import { Box } from "../lib/components"
import { NativeClient } from "../lib/client"
import { fileName } from "../lib/files"
import { BrowserKernel } from "../lib/kernel/index"
import { createBuild123dRoot } from "../lib/renderer"
import { frameCadCamera, resizeCadCamera } from "../lib/three"

describe("client retry, camera aspect, file naming, and unmount cleanup", () => {
  it("clears rejected lazy kernel initialization promise so NativeClient.ready can retry", async () => {
    const fakeKernel = {
      inventory: vi.fn(() => ({ runtime: "test" })),
    } as unknown as BrowserKernel
    const spy = vi
      .spyOn(BrowserKernel, "create")
      .mockRejectedValueOnce(new Error("transient wasm load failure"))
      .mockResolvedValueOnce(fakeKernel)

    try {
      const client = new NativeClient()
      await expect(client.ready).rejects.toThrow("transient wasm load failure")
      expect(await client.ready).toBe(fakeKernel)
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      spy.mockRestore()
    }
  })

  it("keeps orthographic projection invertible when frameCadCamera or resizeCadCamera gets non-positive or non-finite aspect", () => {
    const bounds = { min: [-10, -5, 0] as [number, number, number], max: [10, 5, 8] as [number, number, number] }
    for (const badAspect of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const camera = new THREE.OrthographicCamera()
      frameCadCamera(camera, bounds, "iso", badAspect)
      expect(Number.isFinite(camera.left)).toBe(true)
      expect(Number.isFinite(camera.right)).toBe(true)
      expect(camera.right).toBeGreaterThan(camera.left)
      expect(camera.projectionMatrix.elements.every(Number.isFinite)).toBe(true)
      expect(camera.projectionMatrixInverse.elements.every(Number.isFinite)).toBe(true)

      resizeCadCamera(camera, badAspect)
      expect(Number.isFinite(camera.left)).toBe(true)
      expect(Number.isFinite(camera.right)).toBe(true)
      expect(camera.right).toBeGreaterThan(camera.left)
      expect(camera.projectionMatrixInverse.elements.every(Number.isFinite)).toBe(true)
    }
  })

  it("marks root disposed and clears listeners even when an effect cleanup throws during unmount", () => {
    const listener = vi.fn()
    const root = createBuild123dRoot({ onError: () => {} })
    root.subscribe(listener)

    function ThrowingCleanup() {
      useEffect(() => {
        return () => {
          throw new Error("cleanup boom")
        }
      }, [])
      return <Box length={1} width={1} height={1} />
    }

    root.render(<ThrowingCleanup />)
    expect(() => root.unmount()).toThrow("cleanup boom")
    expect(root.disposed).toBe(true)
    expect(() => root.render(<Box length={1} width={1} height={1} />)).toThrow(/unmounted/)
  })

  it("falls back to default filename when a File-like input has an empty or whitespace name", () => {
    const emptyNameFile = Object.assign(new Blob(["abc"]), { name: "" })
    const blankNameFile = Object.assign(new Blob(["abc"]), { name: "   " })
    expect(fileName(emptyNameFile, "fallback.step")).toBe("fallback.step")
    expect(fileName(blankNameFile, "fallback.step")).toBe("fallback.step")
  })
})
