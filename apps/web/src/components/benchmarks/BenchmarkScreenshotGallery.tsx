import { useEffect, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import { apiClient } from '../../api/client';
import type { BenchmarkScreenshot } from '../../api/types';
import { ImageLightbox } from '../AttachmentImage';

export interface BenchmarkScreenshotGalleryProps {
  screenshots: BenchmarkScreenshot[];
}

function ScreenshotThumbnail({
  shot,
  onOpen,
}: {
  shot: BenchmarkScreenshot;
  onOpen: (src: string, filename: string) => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    const load = async () => {
      try {
        const blob = await apiClient.fetchAttachmentBlob(shot.storageKey);
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      } catch {
        if (!active) return;
        setFailed(true);
      }
    };
    void load();
    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [shot.storageKey]);

  const src = blobUrl ?? (failed ? apiClient.getAttachmentUrl(shot.storageKey) : null);

  return (
    <button
      type="button"
      onClick={() => {
        if (src) onOpen(src, `${shot.label}.png`);
      }}
      className="group relative flex flex-col overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-left transition hover:border-indigo-500/70"
    >
      <div className="relative aspect-video w-full overflow-hidden bg-[var(--bg-surface)]">
        {src ? (
          <img src={src} alt={shot.label} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center text-[10px] text-[var(--text-muted)]">
            Loading...
          </div>
        )}
        <div className="absolute right-1.5 top-1.5 rounded bg-black/70 p-1 text-white opacity-0 transition group-hover:opacity-100">
          <Maximize2 className="h-3 w-3" />
        </div>
      </div>
      <div className="flex items-center justify-between gap-1 px-2 py-1 text-[10px] text-[var(--text-secondary)]">
        <span className="truncate font-medium">{shot.label}</span>
        {shot.diffFromPrevPct !== undefined && (
          <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-[9px] text-indigo-700 dark:text-indigo-300">
            Δ {shot.diffFromPrevPct.toFixed(1)}%
          </span>
        )}
      </div>
    </button>
  );
}

export function BenchmarkScreenshotGallery({ screenshots }: BenchmarkScreenshotGalleryProps) {
  const [lightbox, setLightbox] = useState<{ src: string; filename: string } | null>(null);

  if (screenshots.length === 0) {
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 text-center text-xs text-[var(--text-muted)]">
        No headless browser screenshots captured yet.
      </div>
    );
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {screenshots.map((shot) => (
          <ScreenshotThumbnail
            key={`${shot.storageKey}-${shot.label}`}
            shot={shot}
            onOpen={(src, filename) => setLightbox({ src, filename })}
          />
        ))}
      </div>
      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </>
  );
}
