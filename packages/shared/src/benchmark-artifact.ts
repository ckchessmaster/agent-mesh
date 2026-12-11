export const MAX_BENCHMARK_ARTIFACT_BYTES = 512 * 1024;

export interface ExtractedArtifactResult {
  kind: 'html' | 'svg' | 'none';
  htmlContent: string | null;
  truncatedOutputWarning: boolean;
}

/**
 * Wraps a standalone `<svg ...>...</svg>` snippet in a responsive dark-mode
 * HTML shell so it can be rendered identically in both sandboxed `<iframe>`
 * previews and headless Playwright capture.
 */
export function wrapSvgInHtmlShell(svgMarkup: string): string {
  const trimmed = svgMarkup.trim();
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<title>SVG Benchmark Artifact</title>',
    '<style>',
    '  * { box-sizing: border-box; }',
    '  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #090d16; display: grid; place-items: center; overflow: hidden; }',
    '  svg { max-width: 94vw; max-height: 94vh; width: auto; height: auto; display: block; }',
    '</style>',
    '</head>',
    '<body>',
    trimmed,
    '</body>',
    '</html>',
  ].join('\n');
}

function clampHtmlBytes(html: string): { content: string; truncated: boolean } {
  const buf = Buffer.from(html, 'utf8');
  if (buf.byteLength <= MAX_BENCHMARK_ARTIFACT_BYTES) {
    return { content: html, truncated: false };
  }
  const sliced = buf.subarray(0, MAX_BENCHMARK_ARTIFACT_BYTES).toString('utf8');
  return { content: sliced, truncated: true };
}

function hasUnclosedTagWarning(rawOutput: string, kind: 'html' | 'svg' | 'none'): boolean {
  const lower = rawOutput.toLowerCase();
  if (kind === 'html' || lower.includes('<html') || lower.includes('<!doctype html')) {
    const hasOpenHtml = lower.includes('<html') || lower.includes('<!doctype html');
    const hasCloseHtml = lower.includes('</html>');
    if (hasOpenHtml && !hasCloseHtml) {
      return true;
    }
  }
  if (kind === 'svg' || lower.includes('<svg')) {
    const hasOpenSvg = lower.includes('<svg');
    const hasCloseSvg = lower.includes('</svg>');
    if (hasOpenSvg && !hasCloseSvg) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a single-file renderable HTML or SVG artifact from an LLM's
 * Markdown/text output, detecting likely token-limit truncation and enforcing
 * the 512 KB storage cap.
 */
export function extractRenderableArtifact(outputText: string): ExtractedArtifactResult {
  const text = outputText ?? '';
  if (!text.trim()) {
    return { kind: 'none', htmlContent: null, truncatedOutputWarning: false };
  }

  // Priority 1: Largest fenced ```html ... ``` or ```htm ... ``` block
  const htmlFenceRegex = /```(?:html?|HTML?)\s*\r?\n([\s\S]*?)```/g;
  let bestHtmlFence: string | null = null;
  for (const match of text.matchAll(htmlFenceRegex)) {
    const candidate = match[1]?.trim() ?? '';
    if (candidate && (!bestHtmlFence || candidate.length > bestHtmlFence.length)) {
      bestHtmlFence = candidate;
    }
  }
  if (bestHtmlFence) {
    // If someone put raw SVG inside ```html, treat as html anyway (browser renders it).
    const clamped = clampHtmlBytes(bestHtmlFence);
    return {
      kind: 'html',
      htmlContent: clamped.content,
      truncatedOutputWarning: clamped.truncated || hasUnclosedTagWarning(bestHtmlFence, 'html'),
    };
  }

  // Priority 2: Raw <!DOCTYPE html>...</html> or <html>...</html> document
  const rawHtmlMatch = text.match(/(?:<!DOCTYPE\s+html[^>]*>\s*)?<html[\s\S]*?<\/html>/i);
  if (rawHtmlMatch?.[0]) {
    const candidate = rawHtmlMatch[0].trim();
    const clamped = clampHtmlBytes(candidate);
    return {
      kind: 'html',
      htmlContent: clamped.content,
      truncatedOutputWarning: clamped.truncated,
    };
  }

  // Priority 3: Fenced ```svg ... ``` or standalone <svg ...>...</svg>
  const svgFenceRegex = /```(?:svg|SVG|xml)\s*\r?\n([\s\S]*?)```/g;
  let bestSvgFence: string | null = null;
  for (const match of text.matchAll(svgFenceRegex)) {
    const candidate = match[1]?.trim() ?? '';
    if (/<svg[\s>]/i.test(candidate) && (!bestSvgFence || candidate.length > bestSvgFence.length)) {
      bestSvgFence = candidate;
    }
  }
  if (bestSvgFence) {
    const wrapped = wrapSvgInHtmlShell(bestSvgFence);
    const clamped = clampHtmlBytes(wrapped);
    return {
      kind: 'svg',
      htmlContent: clamped.content,
      truncatedOutputWarning: clamped.truncated || hasUnclosedTagWarning(bestSvgFence, 'svg'),
    };
  }

  const rawSvgMatch = text.match(/<svg[\s\S]*?<\/svg>/i);
  if (rawSvgMatch?.[0]) {
    const wrapped = wrapSvgInHtmlShell(rawSvgMatch[0]);
    const clamped = clampHtmlBytes(wrapped);
    return {
      kind: 'svg',
      htmlContent: clamped.content,
      truncatedOutputWarning: clamped.truncated,
    };
  }

  // Priority 4: Unclosed / truncated HTML or SVG fence or document (hit max_tokens mid-stream)
  const unclosedHtmlFence = text.match(/```(?:html?|HTML?)\s*\r?\n([\s\S]+)$/);
  if (unclosedHtmlFence?.[1]?.trim()) {
    const clamped = clampHtmlBytes(unclosedHtmlFence[1].trim());
    return {
      kind: 'html',
      htmlContent: clamped.content,
      truncatedOutputWarning: true,
    };
  }

  const unclosedRawHtml = text.match(/((?:<!DOCTYPE\s+html[^>]*>\s*)?<html[\s\S]+)$/i);
  if (unclosedRawHtml?.[1]?.trim()) {
    const clamped = clampHtmlBytes(unclosedRawHtml[1].trim());
    return {
      kind: 'html',
      htmlContent: clamped.content,
      truncatedOutputWarning: true,
    };
  }

  const unclosedSvg = text.match(/(<svg[\s\S]+)$/i);
  if (unclosedSvg?.[1]?.trim()) {
    const wrapped = wrapSvgInHtmlShell(`${unclosedSvg[1].trim()}</svg>`);
    const clamped = clampHtmlBytes(wrapped);
    return {
      kind: 'svg',
      htmlContent: clamped.content,
      truncatedOutputWarning: true,
    };
  }

  return {
    kind: 'none',
    htmlContent: null,
    truncatedOutputWarning: hasUnclosedTagWarning(text, 'none'),
  };
}
