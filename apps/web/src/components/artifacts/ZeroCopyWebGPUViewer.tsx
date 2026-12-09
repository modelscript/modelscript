// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { getLsp } from "@modelscript/editor/workbench/util/lsp-worker";
import type { WebGPUSimulationRunner } from "@modelscript/simulate";
import { Label, Text } from "@primer/react";
import React, { useEffect, useMemo, useRef, useState } from "react";

export interface ZeroCopyWebGPUViewerProps {
  // If runner is provided, run in main thread (for VS Code Webview fallback)
  runner?: WebGPUSimulationRunner | undefined;
  // If uri and className are provided, run via OffscreenCanvas in the LSP worker (for ModelScript / Studio)
  uri?: string | undefined;
  className?: string | undefined;
  width?: string | undefined;
  height?: string | undefined;
  isFullScreen?: boolean | undefined;
  // Static or recorded tensor field data for inspection when no live WebGPUSimulationRunner is attached
  initialFieldData?: Float32Array | number[] | undefined;
  viewConfig?:
    | {
        initialFieldData?: Float32Array | number[] | undefined;
        uri?: string | undefined;
        className?: string | undefined;
        height?: string | undefined;
        [key: string]: unknown;
      }
    | undefined;
}

const NO_RUNNER_STATUS = "No WebGPU simulation runner or field tensor attached.";

const SHADER_CODE = `
@group(0) @binding(0) var<storage, read> sim_state: array<f32>;

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) color: vec3<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
    var out: VertexOutput;
    
    let total_states = f32(arrayLength(&sim_state));
    let x = (f32(vertexIndex) / max(total_states - 1.0, 1.0)) * 2.0 - 1.0;
    let y = sim_state[vertexIndex] * 0.1;

    out.position = vec4<f32>(x, y, 0.0, 1.0);
    
    let r = clamp(y + 0.5, 0.0, 1.0);
    let b = clamp(0.5 - y, 0.0, 1.0);
    out.color = vec3<f32>(r, 0.5, b);
    
    return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
    return vec4<f32>(in.color, 1.0);
}
`;

function renderCanvas2DFallback(canvas: HTMLCanvasElement, data: Float32Array): void {
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) return;

  const w = canvas.width || 640;
  const h = canvas.height || 360;
  ctx2d.fillStyle = "#0d0d12";
  ctx2d.fillRect(0, 0, w, h);

  if (data.length === 0) return;

  const n = data.length;
  ctx2d.strokeStyle = "#22d3ee";
  ctx2d.lineWidth = 2;
  ctx2d.beginPath();

  let drawingSegment = false;
  let nanCount = 0;
  for (let i = 0; i < n; i++) {
    const val = data[i]!;
    const x = (i / Math.max(n - 1, 1)) * w;
    if (!Number.isFinite(val)) {
      if (drawingSegment) {
        ctx2d.stroke();
        ctx2d.beginPath();
        drawingSegment = false;
      }
      nanCount++;
      continue;
    }
    const normY = Math.max(-1, Math.min(1, val * 0.1));
    const y = h * 0.5 - normY * (h * 0.42);
    if (!drawingSegment) {
      ctx2d.moveTo(x, y);
      drawingSegment = true;
    } else {
      ctx2d.lineTo(x, y);
    }
  }
  if (drawingSegment) {
    ctx2d.stroke();
  }

  // Render explicit magenta (#ff00ff) NaN indicators along the midline
  if (nanCount > 0) {
    ctx2d.fillStyle = "#ff00ff";
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(data[i]!)) {
        const x = (i / Math.max(n - 1, 1)) * w;
        ctx2d.fillRect(Math.max(0, x - 2), h * 0.5 - 6, 4, 12);
      }
    }
  }
}

export const ZeroCopyWebGPUViewer: React.FC<ZeroCopyWebGPUViewerProps> = ({
  runner,
  uri: propUri,
  className: propClassName,
  width = "100%",
  height: propHeight,
  isFullScreen = false,
  initialFieldData: propFieldData,
  viewConfig,
}) => {
  const height = isFullScreen
    ? "100%"
    : (propHeight ?? (typeof viewConfig?.height === "string" ? viewConfig.height : "100%"));
  const uri = propUri ?? (typeof viewConfig?.uri === "string" ? viewConfig.uri : undefined);
  const className = propClassName ?? (typeof viewConfig?.className === "string" ? viewConfig.className : undefined);
  const rawFieldData = propFieldData ?? viewConfig?.initialFieldData;

  useEffect(() => {
    const readyTimer = setTimeout(() => {
      window.__ARTIFACT_READY = true;
    }, 400);
    return () => clearTimeout(readyTimer);
  }, [runner, uri, rawFieldData]);

  const staticTensor = useMemo<Float32Array | null>(() => {
    if (!rawFieldData) return null;
    if (rawFieldData instanceof Float32Array) {
      return rawFieldData.length > 0 ? rawFieldData : null;
    }
    if (Array.isArray(rawFieldData) && rawFieldData.length > 0) {
      return new Float32Array(
        rawFieldData.map((v) => {
          if (v === null || v === undefined || (typeof v === "string" && v === "")) return NaN;
          const n = Number(v);
          return Number.isFinite(n) ? n : NaN;
        }),
      );
    }
    return null;
  }, [rawFieldData]);

  const nanCount = useMemo(() => {
    if (!staticTensor) return 0;
    let count = 0;
    for (let i = 0; i < staticTensor.length; i++) {
      if (!Number.isFinite(staticTensor[i]!)) count++;
    }
    return count;
  }, [staticTensor]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hasTransferredRef = useRef(false);
  const redrawStaticRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<string>(() =>
    runner ? "Initializing..." : staticTensor ? "Recorded Tensor Field" : NO_RUNNER_STATUS,
  );

  useEffect(() => {
    if (!canvasRef.current) return;
    const canvas = canvasRef.current;

    let cancelled = false;
    let animationFrameId: number | null = null;
    let standaloneBuffer: GPUBuffer | null = null;
    let standaloneDevice: GPUDevice | null = null;

    if (runner) {
      // MAIN THREAD ZERO-COPY WEBGPU RUNNER
      setStatus("Zero-Copy GPU Render (WebGPUSimulationRunner Attached)");
      const initMainThread = async () => {
        if (typeof navigator === "undefined" || !("gpu" in navigator) || !navigator.gpu) {
          setStatus("WebGPU is not supported on this browser or origin (requires secure context HTTPS).");
          return;
        }

        const context = canvas.getContext("webgpu");
        if (!context) {
          setStatus("WebGPU context not available.");
          return;
        }

        const device = runner.device;
        const format = navigator.gpu.getPreferredCanvasFormat();

        context.configure({ device, format, alphaMode: "premultiplied" });

        const shaderModule = device.createShaderModule({ code: SHADER_CODE });
        const pipeline = device.createRenderPipeline({
          layout: "auto",
          vertex: { module: shaderModule, entryPoint: "vs_main" },
          fragment: { module: shaderModule, entryPoint: "fs_main", targets: [{ format }] },
          primitive: { topology: "line-strip" },
        });

        const bindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: runner.stateBuffer } }],
        });

        const numVars = runner.buffers.varCount;
        let currentTime = 0;
        const dt = 0.001;

        const render = () => {
          if (cancelled) return;

          for (let i = 0; i < 10; i++) {
            runner.stepSimulation(dt, currentTime);
            currentTime += dt;
          }

          const commandEncoder = device.createCommandEncoder();
          const textureView = context.getCurrentTexture().createView();
          const renderPass = commandEncoder.beginRenderPass({
            colorAttachments: [
              {
                view: textureView,
                clearValue: { r: 0.05, g: 0.05, b: 0.07, a: 1.0 },
                loadOp: "clear",
                storeOp: "store",
              },
            ],
          });
          renderPass.setPipeline(pipeline);
          renderPass.setBindGroup(0, bindGroup);
          renderPass.draw(numVars, 1, 0, 0);
          renderPass.end();

          device.queue.submit([commandEncoder.finish()]);
          animationFrameId = requestAnimationFrame(render);
        };
        render();
      };
      void initMainThread();
    } else if (uri && getLsp()) {
      // OFFSCREEN CANVAS (LSP Web Worker via side-channel)
      if (hasTransferredRef.current) {
        setStatus("Running via OffscreenCanvas (LSP Worker)");
        return;
      }

      setStatus("Running via OffscreenCanvas (LSP Worker)");
      try {
        if (!canvas.transferControlToOffscreen) {
          setStatus("OffscreenCanvas is not supported in this browser.");
          return;
        }
        const offscreen = canvas.transferControlToOffscreen();
        hasTransferredRef.current = true;
        window.dispatchEvent(
          new CustomEvent("START_ZERO_COPY_LSP", {
            detail: { canvas: offscreen, uri, className },
          }),
        );
      } catch (e: unknown) {
        setStatus("OffscreenCanvas initialization error: " + (e instanceof Error ? e.message : String(e)));
      }
    } else if (staticTensor) {
      const nanSuffix = nanCount > 0 ? ` · ${nanCount} NaN` : "";
      setStatus(`Recorded Tensor Field (${staticTensor.length} states${nanSuffix})`);

      const initStaticTensorPreview = async () => {
        const numStates = staticTensor.length;
        const stateArray = new Float32Array(staticTensor);
        const draw2D = () => renderCanvas2DFallback(canvas, stateArray);

        if (typeof navigator === "undefined" || !("gpu" in navigator) || !navigator.gpu) {
          redrawStaticRef.current = draw2D;
          draw2D();
          return;
        }

        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (!adapter || cancelled) {
            if (!cancelled) {
              redrawStaticRef.current = draw2D;
              draw2D();
            }
            return;
          }
          const device = await adapter.requestDevice();
          if (cancelled) {
            device.destroy();
            return;
          }
          standaloneDevice = device;
          const context = canvas.getContext("webgpu");
          if (!context) {
            redrawStaticRef.current = draw2D;
            draw2D();
            return;
          }
          const format = navigator.gpu.getPreferredCanvasFormat();
          context.configure({ device, format, alphaMode: "premultiplied" });

          const byteLength = Math.max(16, stateArray.byteLength);
          const gpuBuffer = device.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          standaloneBuffer = gpuBuffer;

          const shaderModule = device.createShaderModule({ code: SHADER_CODE });
          const pipeline = device.createRenderPipeline({
            layout: "auto",
            vertex: { module: shaderModule, entryPoint: "vs_main" },
            fragment: { module: shaderModule, entryPoint: "fs_main", targets: [{ format }] },
            primitive: { topology: "line-strip" },
          });
          const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: gpuBuffer } }],
          });

          device.queue.writeBuffer(gpuBuffer, 0, stateArray.buffer, stateArray.byteOffset, stateArray.byteLength);
          const drawWebGpuFrame = () => {
            if (cancelled) return;
            const commandEncoder = device.createCommandEncoder();
            const textureView = context.getCurrentTexture().createView();
            const renderPass = commandEncoder.beginRenderPass({
              colorAttachments: [
                {
                  view: textureView,
                  clearValue: { r: 0.05, g: 0.05, b: 0.07, a: 1.0 },
                  loadOp: "clear",
                  storeOp: "store",
                },
              ],
            });
            renderPass.setPipeline(pipeline);
            renderPass.setBindGroup(0, bindGroup);
            renderPass.draw(numStates, 1, 0, 0);
            renderPass.end();
            device.queue.submit([commandEncoder.finish()]);
          };
          redrawStaticRef.current = drawWebGpuFrame;
          drawWebGpuFrame();
        } catch {
          redrawStaticRef.current = draw2D;
          draw2D();
        }
      };
      void initStaticTensorPreview();
    } else if (uri) {
      redrawStaticRef.current = null;
      setStatus("LSP Worker is not running — OffscreenCanvas transfer skipped.");
    } else {
      redrawStaticRef.current = null;
      setStatus(NO_RUNNER_STATUS);
    }

    return () => {
      cancelled = true;
      redrawStaticRef.current = null;
      if (animationFrameId !== null) {
        cancelAnimationFrame(animationFrameId);
      }
      standaloneBuffer?.destroy();
      standaloneDevice?.destroy();
    };
  }, [runner, uri, className, staticTensor, nanCount]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const syncSize = () => {
      if (hasTransferredRef.current) return;
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const rect = canvas.getBoundingClientRect();
      const targetW = Math.max(1, Math.round((rect.width || 640) * dpr));
      const targetH = Math.max(1, Math.round((rect.height || 360) * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        redrawStaticRef.current?.();
      }
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  const isLspRunning = Boolean(getLsp());
  const isZeroCopyActive = Boolean(runner || (uri && isLspRunning));
  const hasVisualData = Boolean(runner || uri || staticTensor);

  return (
    <Box
      width={width}
      height={height}
      borderRadius="8px"
      overflow="hidden"
      position="relative"
      backgroundColor="var(--color-canvas-default)"
      border="1px solid var(--color-border-default)"
    >
      <Box
        position="absolute"
        top={16}
        left={16}
        bg="var(--color-canvas-overlay)"
        p={2}
        borderRadius="6px"
        boxShadow="var(--color-shadow-medium)"
        display="flex"
        flexDirection="column"
        gap={1}
        zIndex={2}
      >
        <Box display="flex" alignItems="center" gap={2}>
          <Text fontSize="12px" fontWeight="bold">
            {isZeroCopyActive ? "Zero-Copy GPU Render" : staticTensor ? "Recorded Tensor Field" : "WebGPU Viewport"}
          </Text>
          <Label variant={isZeroCopyActive ? "success" : staticTensor ? "accent" : "secondary"}>
            {isZeroCopyActive
              ? "Zero-Copy GPU"
              : staticTensor
                ? `Recorded Tensor (${staticTensor.length} pts)`
                : "No Runner Attached"}
          </Label>
        </Box>
        <Text fontSize="10px" display="block" color="var(--color-fg-muted)">
          {status}
        </Text>
      </Box>
      {hasVisualData ? (
        <canvas ref={canvasRef} width={640} height={360} style={{ width: "100%", height: "100%", display: "block" }} />
      ) : (
        <Box
          width="100%"
          height="100%"
          display="flex"
          alignItems="center"
          justifyContent="center"
          p={4}
          textAlign="center"
        >
          <Text color="var(--color-fg-muted)" fontSize="13px">
            {NO_RUNNER_STATUS}
          </Text>
        </Box>
      )}
    </Box>
  );
};

export default ZeroCopyWebGPUViewer;
