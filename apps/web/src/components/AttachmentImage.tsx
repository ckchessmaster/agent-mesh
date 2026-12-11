import { useEffect, useState } from 'react';
import type { Attachment } from '@agentmesh/shared';
import { FileText, Maximize2, X } from 'lucide-react';
import { apiClient } from '../api/client';

export function AttachmentPreview({
  attachment,
  compact = false,
  onOpenLightbox,
}: {
  attachment: Attachment;
  compact?: boolean;
  onOpenLightbox?: (src: string, filename: string) => void;
}) {
  const isImage = attachment.mimeType.startsWith('image/');
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isImage) return;
    let active = true;
    let createdUrl: string | null = null;

    const load = async () => {
      try {
        const blob = await apiClient.fetchAttachmentBlob(attachment.storageKey);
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
  }, [attachment.storageKey, isImage]);

  if (!isImage) {
    return (
      <div className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-secondary)]">
        <FileText className="h-4 w-4 shrink-0 text-indigo-700 dark:text-indigo-400" />
        <span className="max-w-[180px] truncate font-medium text-[var(--text-primary)]">
          {attachment.filename}
        </span>
      </div>
    );
  }

  const src = blobUrl ?? (failed ? apiClient.getAttachmentUrl(attachment.storageKey) : null);

  return (
    <button
      type="button"
      onClick={() => {
        if (src && onOpenLightbox) onOpenLightbox(src, attachment.filename);
      }}
      className={`group relative overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-left transition hover:border-indigo-500/60 ${
        compact ? 'h-16 w-16' : 'max-w-[260px]'
      }`}
      title={`View ${attachment.filename}`}
    >
      {src ? (
        <img
          src={src}
          alt={attachment.filename}
          className={compact ? 'h-full w-full object-cover' : 'max-h-52 w-auto object-contain'}
        />
      ) : (
        <div className="flex h-20 w-28 items-center justify-center text-[11px] text-[var(--text-muted)]">
          Loading…
        </div>
      )}
      {!compact && (
        <div className="absolute right-1.5 top-1.5 rounded-md bg-black/65 p-1 text-white opacity-80 transition sm:opacity-0 sm:group-hover:opacity-100">
          <Maximize2 className="h-3.5 w-3.5" />
        </div>
      )}
    </button>
  );
}

export function ImageLightbox({
  image,
  onClose,
}: {
  image: { src: string; filename: string } | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!image) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="relative flex max-h-[92vh] max-w-[94vw] flex-col items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex w-full items-center justify-between gap-4 text-xs text-zinc-300">
          <span className="truncate font-medium">{image.filename}</span>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-white/10 text-white hover:bg-white/20"
            aria-label="Close preview"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <img
          src={image.src}
          alt={image.filename}
          className="max-h-[84vh] max-w-full rounded-xl border border-white/10 object-contain shadow-2xl"
        />
      </div>
    </div>
  );
}
