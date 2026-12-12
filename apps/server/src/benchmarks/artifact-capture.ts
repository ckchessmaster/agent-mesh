import {
  extractRenderableArtifact,
  type BenchmarkArtifactKind,
  type BenchmarkCaptureConfig,
  type BenchmarkCellArtifact,
  type BenchmarkScreenshot,
} from '@agentmesh/shared';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import { buildAttachmentUrl, type AttachmentStorage } from '../storage/s3.js';

export interface CaptureCellArtifactParams {
  runId: string;
  cellId: string;
  outputText: string;
  existingHtmlContent?: string | null;
  existingKind?: BenchmarkArtifactKind;
  existingFilePath?: string | null;
  artifactKind?: BenchmarkArtifactKind;
  captureProbe?: BenchmarkCaptureConfig;
  worktreePath?: string | null;
  runnerId?: string;
  runnerHub: RunnerDispatcher;
  attachmentStorage?: AttachmentStorage;
  onCapturing?: () => Promise<void> | void;
}

async function uploadScreenshots(params: {
  runId: string;
  cellId: string;
  screenshots: Array<{
    label: string;
    pngBase64: string;
    width: number;
    height: number;
    diffFromPrevPct?: number;
  }>;
  attachmentStorage?: AttachmentStorage;
}): Promise<BenchmarkScreenshot[]> {
  const { runId, cellId, screenshots, attachmentStorage } = params;
  if (!attachmentStorage || screenshots.length === 0) {
    return [];
  }

  const uploaded: BenchmarkScreenshot[] = [];
  const capturedAt = new Date().toISOString();
  for (let i = 0; i < screenshots.length; i += 1) {
    const shot = screenshots[i]!;
    const buffer = Buffer.from(shot.pngBase64, 'base64');
    const safeLabel = shot.label.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || `frame_${i}`;
    const stored = await attachmentStorage.uploadAttachment({
      sessionId: `bench-${runId}`,
      messageId: cellId,
      filename: `${cellId.slice(0, 8)}-${i}-${safeLabel}.png`,
      contentType: 'image/png',
      body: buffer,
    });
    uploaded.push({
      label: shot.label,
      storageKey: stored.storageKey,
      url: stored.url ?? buildAttachmentUrl(stored.storageKey),
      width: shot.width,
      height: shot.height,
      capturedAt,
      ...(shot.diffFromPrevPct !== undefined ? { diffFromPrevPct: shot.diffFromPrevPct } : {}),
    });
  }
  return uploaded;
}

/**
 * Extracts a renderable HTML/SVG artifact (from either an Agentic worktree
 * or model output text), dispatches headless Playwright visual capture to an
 * available runner, and uploads captured screenshots to `AttachmentStorage`.
 */
export async function captureAndStoreCellArtifact(
  params: CaptureCellArtifactParams,
): Promise<BenchmarkCellArtifact | null> {
  const {
    runId,
    cellId,
    outputText,
    existingHtmlContent,
    existingKind,
    existingFilePath,
    artifactKind,
    captureProbe,
    worktreePath,
    runnerId,
    runnerHub,
    attachmentStorage,
    onCapturing,
  } = params;

  const isExplicitVisualTask =
    artifactKind === 'html' || artifactKind === 'svg' || Boolean(captureProbe);
  const extractedFromOutput = extractRenderableArtifact(outputText);

  if (artifactKind === 'none') {
    return null;
  }

  // Try worktree extraction + capture first for explicit visual agentic tasks
  if (worktreePath && isExplicitVisualTask && runnerHub.requestBenchmarkCapture) {
    if (onCapturing) await onCapturing();
    try {
      const captureRes = await runnerHub.requestBenchmarkCapture({
        runnerId,
        worktreePath,
        probe: captureProbe,
        timeoutMs: 35_000,
      });

      if (captureRes.extractedHtml) {
        // 2-hop rendering: the pinned (workspace) runner extracted the HTML but
        // could not render it (e.g. no Playwright/Chromium installed). Re-dispatch
        // the extraction HTML — local JS/CSS assets are already inlined by the
        // runner — to any online Playwright-capable runner for screenshots.
        let renderRes = captureRes;
        if (!captureRes.ok && captureRes.screenshots.length === 0) {
          try {
            const hop2 = await runnerHub.requestBenchmarkCapture({
              htmlContent: captureRes.extractedHtml,
              probe: captureProbe,
              timeoutMs: 35_000,
            });
            if (hop2.ok) renderRes = hop2;
          } catch {
            // Keep the first-hop result when the render hop fails
          }
        }

        const screenshots = await uploadScreenshots({
          runId,
          cellId,
          screenshots: renderRes.screenshots,
          attachmentStorage,
        });
        const kind: 'html' | 'svg' = captureRes.extractedFilePath?.toLowerCase().endsWith('.svg')
          ? 'svg'
          : 'html';
        return {
          kind,
          source: 'worktree_file',
          filePath: captureRes.extractedFilePath ?? null,
          htmlContent: captureRes.extractedHtml,
          truncatedOutputWarning: false,
          captureStatus: renderRes.ok ? 'captured' : 'skipped',
          captureError: renderRes.ok ? null : renderRes.error ?? null,
          screenshots,
          consoleLogs: renderRes.consoleLogs ?? [],
          runtimeErrorCount: renderRes.runtimeErrorCount ?? 0,
          nonEmptyRender: renderRes.nonEmptyRender ?? null,
          animationDeltaPct: renderRes.animationDeltaPct ?? null,
          capturedAt: renderRes.ok ? new Date().toISOString() : null,
        };
      }
    } catch {
      // Fall back to outputText extraction if worktree capture failed
    }
  }

  const effectiveHtml = existingHtmlContent || extractedFromOutput.htmlContent;
  const effectiveKind: 'html' | 'svg' | 'none' = existingHtmlContent
    ? existingKind === 'svg'
      ? 'svg'
      : 'html'
    : extractedFromOutput.kind;
  const effectiveSource = existingHtmlContent && existingFilePath ? 'worktree_file' : 'output_text';

  if (effectiveKind === 'none' || !effectiveHtml) {
    if (!isExplicitVisualTask) {
      return null;
    }
    return {
      kind: 'none',
      source: 'output_text',
      filePath: null,
      htmlContent: null,
      truncatedOutputWarning: extractedFromOutput.truncatedOutputWarning,
      captureStatus: 'skipped',
      captureError: 'No renderable HTML or SVG artifact found in output',
      screenshots: [],
      consoleLogs: [],
      runtimeErrorCount: 0,
      nonEmptyRender: null,
      animationDeltaPct: null,
      capturedAt: null,
    };
  }

  if (onCapturing) await onCapturing();

  if (!runnerHub.requestBenchmarkCapture) {
    return {
      kind: effectiveKind,
      source: effectiveSource,
      filePath: existingFilePath ?? null,
      htmlContent: effectiveHtml,
      truncatedOutputWarning: extractedFromOutput.truncatedOutputWarning,
      captureStatus: 'skipped',
      captureError: 'Runner visual capture is not configured',
      screenshots: [],
      consoleLogs: [],
      runtimeErrorCount: 0,
      nonEmptyRender: null,
      animationDeltaPct: null,
      capturedAt: null,
    };
  }

  try {
    let captureRes = await runnerHub.requestBenchmarkCapture({
      runnerId,
      htmlContent: effectiveHtml,
      probe: captureProbe,
      timeoutMs: 35_000,
    });
    if (!captureRes.ok && runnerId) {
      // Rendering self-contained HTML needs no workspace affinity: retry on any
      // Playwright-capable runner when the pinned one could not render.
      try {
        const hop2 = await runnerHub.requestBenchmarkCapture({
          htmlContent: effectiveHtml,
          probe: captureProbe,
          timeoutMs: 35_000,
        });
        if (hop2.ok) captureRes = hop2;
      } catch {
        // Keep the first result when the render hop fails
      }
    }
    const screenshots = await uploadScreenshots({
      runId,
      cellId,
      screenshots: captureRes.screenshots,
      attachmentStorage,
    });
    return {
      kind: effectiveKind,
      source: effectiveSource,
      filePath: existingFilePath ?? null,
      htmlContent: effectiveHtml,
      truncatedOutputWarning: extractedFromOutput.truncatedOutputWarning,
      captureStatus: captureRes.ok ? 'captured' : 'skipped',
      captureError: captureRes.ok ? null : captureRes.error ?? null,
      screenshots,
      consoleLogs: captureRes.consoleLogs ?? [],
      runtimeErrorCount: captureRes.runtimeErrorCount ?? 0,
      nonEmptyRender: captureRes.nonEmptyRender ?? null,
      animationDeltaPct: captureRes.animationDeltaPct ?? null,
      capturedAt: captureRes.ok ? new Date().toISOString() : null,
    };
  } catch (err) {
    return {
      kind: effectiveKind,
      source: effectiveSource,
      filePath: existingFilePath ?? null,
      htmlContent: effectiveHtml,
      truncatedOutputWarning: extractedFromOutput.truncatedOutputWarning,
      captureStatus: 'skipped',
      captureError: err instanceof Error ? err.message : String(err),
      screenshots: [],
      consoleLogs: [],
      runtimeErrorCount: 0,
      nonEmptyRender: null,
      animationDeltaPct: null,
      capturedAt: null,
    };
  }
}
