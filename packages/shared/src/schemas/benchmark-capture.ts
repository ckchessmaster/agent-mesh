import { z } from 'zod';

// ---------------------------------------------------------------------------
// Shared Visual Capture & Telemetry Schemas (imported by both benchmarks & runner-rpc)
// ---------------------------------------------------------------------------

export const BenchmarkArtifactKindSchema = z.enum(['html', 'svg', 'none']);
export type BenchmarkArtifactKind = z.infer<typeof BenchmarkArtifactKindSchema>;

export const BenchmarkCaptureStepSchema = z.object({
  action: z.enum(['wait', 'click_text', 'click_selector', 'drag_center', 'press_key']),
  label: z.string().min(1).max(64),
  durationMs: z.number().int().min(0).max(30_000).optional(),
  text: z.string().max(120).optional(),
  selector: z.string().max(200).optional(),
  key: z.string().max(40).optional(),
  dx: z.number().int().min(-1000).max(1000).optional(),
  dy: z.number().int().min(-1000).max(1000).optional(),
  screenshot: z.boolean().default(true),
});
export type BenchmarkCaptureStep = z.infer<typeof BenchmarkCaptureStepSchema>;

export const BenchmarkCaptureConfigSchema = z.object({
  viewportWidth: z.number().int().min(320).max(1920).default(1280),
  viewportHeight: z.number().int().min(240).max(1200).default(800),
  waitAfterLoadMs: z.number().int().min(0).max(15_000).default(500),
  steps: z.array(BenchmarkCaptureStepSchema).max(12).default([]),
});
export type BenchmarkCaptureConfig = z.infer<typeof BenchmarkCaptureConfigSchema>;

export const BenchmarkConsoleEntrySchema = z.object({
  level: z.enum(['error', 'warn', 'pageerror', 'requestfailed']),
  text: z.string(),
  timestampMs: z.number().nonnegative(),
});
export type BenchmarkConsoleEntry = z.infer<typeof BenchmarkConsoleEntrySchema>;

export const RunnerBenchmarkScreenshotPayloadSchema = z.object({
  label: z.string().min(1),
  pngBase64: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  diffFromPrevPct: z.number().min(0).max(100).optional(),
});
export type RunnerBenchmarkScreenshotPayload = z.infer<typeof RunnerBenchmarkScreenshotPayloadSchema>;
