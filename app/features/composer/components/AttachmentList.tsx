'use client';

import { useEffect, useId, useState, type FocusEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ChatAttachment } from '../attachmentTypes';
import { getAttachmentIconLabel, getAttachmentTypeLabel, formatBytes } from '../attachmentHelpers';

interface AttachmentListProps {
  attachments?: ChatAttachment[];
  mode?: 'composer' | 'message';
  onRemove?: (id: string) => void;
  onPreview?: (dataUrl: string) => void;
}

interface HoverPreview {
  attachment: ChatAttachment;
  left: number;
  bottom: number;
  maxWidth: number;
  maxHeight: number;
  /** The themed page, so the preview gets the theme's colors. */
  host: Element;
}

/** Margin kept between the hover preview and the chip or the window edge. */
const HOVER_PREVIEW_GAP = 8;

export function AttachmentList({
  attachments,
  mode = 'message',
  onRemove,
  onPreview,
}: AttachmentListProps) {
  const [hoverPreview, setHoverPreview] = useState<HoverPreview | null>(null);
  const hoverPreviewId = useId();
  const hoverPreviewShown = hoverPreview !== null && hoverPreview.maxHeight > 48;

  useEffect(() => {
    if (!hoverPreview) return;
    const hide = () => setHoverPreview(null);
    // Hovering doesn't move focus to the chip, so Escape is handled wherever focus is.
    const hideOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('keydown', hideOnEscape);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('keydown', hideOnEscape);
    };
  }, [hoverPreview]);

  useEffect(() => {
    if (hoverPreview && !attachments?.some(attachment => attachment.id === hoverPreview.attachment.id)) setHoverPreview(null);
  }, [attachments, hoverPreview]);

  if (!attachments?.length) return null;

  // The chip and the composer clip their overflow, so the larger preview is shown above the chip in a portal.
  const showHoverPreview = (attachment: ChatAttachment, button: HTMLElement) => {
    const rect = (button.closest('.attachmentChip') ?? button).getBoundingClientRect();
    const left = Math.max(HOVER_PREVIEW_GAP, rect.left);
    setHoverPreview({
      attachment,
      left,
      maxWidth: window.innerWidth - left - HOVER_PREVIEW_GAP,
      bottom: window.innerHeight - rect.top + HOVER_PREVIEW_GAP,
      maxHeight: rect.top - 2 * HOVER_PREVIEW_GAP,
      host: button.closest('.page') ?? document.body,
    });
  };
  const onPointerEnter = (attachment: ChatAttachment) => (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse') showHoverPreview(attachment, event.currentTarget);
  };
  const onFocus = (attachment: ChatAttachment) => (event: FocusEvent<HTMLButtonElement>) => {
    if (event.currentTarget.matches(':focus-visible')) showHoverPreview(attachment, event.currentTarget);
  };
  const hideHoverPreview = () => setHoverPreview(null);

  return (
    <div className={mode === 'composer' ? 'attachmentTray' : 'messageAttachments'}>
      {attachments.map((attachment) => (
        <div
          key={attachment.id}
          className={mode === 'composer' ? 'attachmentChip' : 'messageAttachment'}
          title={mode === 'composer' && attachment.kind !== 'image' ? `${attachment.name} · ${getAttachmentTypeLabel(attachment)} · ${formatBytes(attachment.size)}` : undefined}
        >
          {attachment.kind === 'image' && mode === 'composer' ? (
            <button
              type="button"
              className="attachmentPreviewButton"
              aria-label={`Preview ${attachment.name}`}
              aria-describedby={hoverPreviewShown && hoverPreview.attachment.id === attachment.id ? hoverPreviewId : undefined}
              onClick={() => { hideHoverPreview(); onPreview?.(attachment.dataUrl); }}
              onPointerEnter={onPointerEnter(attachment)}
              onPointerLeave={hideHoverPreview}
              onFocus={onFocus(attachment)}
              onBlur={hideHoverPreview}
            >
              <img src={attachment.dataUrl} alt="" className="attachmentThumb" />
              <span className="attachmentMeta">
                <span className="attachmentName">{attachment.name}</span>
              </span>
            </button>
          ) : attachment.kind === 'image' && mode === 'message' ? (
            <span className="messageAttachmentImageWrap" tabIndex={0} aria-label={`Preview ${attachment.name}`}
              onClick={() => { onPreview?.(attachment.dataUrl); }}
              style={{ cursor: 'pointer' }}
            >
              <img
                src={attachment.dataUrl}
                alt={attachment.name}
                className="messageAttachmentImage"
              />
              <span className="messageAttachmentPreview" aria-hidden="true">
                <img src={attachment.dataUrl} alt="" className="messageAttachmentPreviewImage" />
              </span>
            </span>
          ) : attachment.kind === 'image' ? (
            <img
              src={attachment.dataUrl}
              alt={attachment.name}
              className={mode === 'composer' ? 'attachmentThumb' : 'messageAttachmentImage'}
            />
          ) : (
            <div className={mode === 'composer' ? 'attachmentFileIcon' : 'messageAttachmentFileIcon'} aria-hidden="true">
              <span className="attachmentFileIconLabel">{getAttachmentIconLabel(attachment)}</span>
            </div>
          )}
          {attachment.kind === 'image' && mode === 'composer' ? null : (
            <div className="attachmentMeta">
              <span className="attachmentName" title={attachment.name}>{attachment.name}</span>
              {mode === 'composer' ? null : <span className="attachmentDetails">{getAttachmentTypeLabel(attachment)} · {formatBytes(attachment.size)}</span>}
            </div>
          )}
          {mode === 'composer' ? (
            <button
              type="button"
              className="attachmentRemoveButton"
              aria-label={`Remove ${attachment.name}`}
              title={`Remove ${attachment.name}`}
              onClick={() => onRemove?.(attachment.id)}
            >
              ×
            </button>
          ) : null}
        </div>
      ))}
      {hoverPreviewShown ? createPortal(
        <div
          id={hoverPreviewId}
          className="attachmentHoverPreview"
          role="tooltip"
          style={{ left: hoverPreview.left, bottom: hoverPreview.bottom, maxWidth: Math.min(560, hoverPreview.maxWidth), maxHeight: hoverPreview.maxHeight }}
        >
          {/* The caption names the image, so the picture itself is left out of the description. */}
          <img src={hoverPreview.attachment.dataUrl} alt="" className="attachmentHoverPreviewImage" />
          <span className="attachmentHoverPreviewCaption">
            {hoverPreview.attachment.name} · {getAttachmentTypeLabel(hoverPreview.attachment)} · {formatBytes(hoverPreview.attachment.size)}
          </span>
        </div>,
        hoverPreview.host,
      ) : null}
    </div>
  );
}
