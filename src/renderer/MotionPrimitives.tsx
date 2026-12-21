import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

export const SPRING_SNAPPY = {
  type: 'spring' as const,
  duration: 0.32,
  bounce: 0,
};

export const SPRING_GENTLE = {
  type: 'spring' as const,
  duration: 0.42,
  bounce: 0,
};

/** Renders functional numeric metrics without per-frame React state re-renders. */
export function AnimatedNumber({ value }: { value: number }) {
  return <>{Number.isFinite(value) ? value.toLocaleString() : '—'}</>;
}

/** Stacked label grid that prevents button width shifts when text swaps between idle and active states. */
export function SwapButtonLabel({
  active,
  idleLabel,
  activeLabel,
  idleIcon,
  activeIcon,
}: {
  active: boolean;
  idleLabel: string;
  activeLabel: string;
  idleIcon?: ReactNode;
  activeIcon?: ReactNode;
}) {
  return (
    <span className="button-labels">
      <span data-hidden={active ? 'true' : undefined} aria-hidden={active || undefined}>
        {idleIcon}
        <span>{idleLabel}</span>
      </span>
      <span data-hidden={!active ? 'true' : undefined} aria-hidden={!active || undefined}>
        {activeIcon}
        <span>{activeLabel}</span>
      </span>
    </span>
  );
}

const HOLD_CONFIRM_MS = 1100;

/**
 * Asymmetric hold-to-confirm button for destructive actions.
 * Slow linear fill during deliberate hold; snappy 200ms ease-out snap-back on cancel.
 */
export function HoldConfirmButton({
  onConfirm,
  label,
  holdingLabel = 'Hold…',
  className = 'ghost-btn danger-text',
  disabled = false,
  title,
  icon,
}: {
  onConfirm: () => void;
  label: string;
  holdingLabel?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  icon?: ReactNode;
}) {
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number | null>(null);

  const clearHold = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setHolding(false);
  };

  useEffect(() => clearHold, []);

  const beginHold = () => {
    if (disabled || timerRef.current !== null) return;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setHolding(false);
      onConfirm();
    }, HOLD_CONFIRM_MS);
  };

  return (
    <button
      type="button"
      className={`${className} hold-confirm-btn`}
      data-holding={holding ? 'true' : undefined}
      disabled={disabled}
      title={title}
      aria-label={title ? `${title} (hold to confirm)` : `${label} (hold to confirm)`}
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        beginHold();
      }}
      onPointerUp={clearHold}
      onPointerCancel={clearHold}
      onLostPointerCapture={clearHold}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
          e.preventDefault();
          beginHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          clearHold();
        }
      }}
      onBlur={clearHold}
    >
      <span className="hold-confirm-fill" aria-hidden="true" />
      <span className="hold-confirm-content">
        <SwapButtonLabel
          active={holding}
          idleIcon={icon}
          activeIcon={icon}
          idleLabel={label}
          activeLabel={holdingLabel}
        />
      </span>
    </button>
  );
}

/**
 * Interruptible, focus-trapped modal dialog with Escape handling and pointer-events pass-through on exit.
 */
export function ModalDialog({
  open,
  onClose,
  wide = false,
  ariaLabel,
  children,
}: {
  open: boolean;
  onClose: () => void;
  wide?: boolean;
  ariaLabel: string;
  children: ReactNode;
}) {
  const [rendered, setRendered] = useState(open);
  const [closing, setClosing] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (!rendered) {
        previousFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      setClosing(false);
      setRendered(true);
      return;
    }

    if (rendered && !closing) {
      setClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        setRendered(false);
        setClosing(false);
        previousFocusRef.current?.focus();
      }, 160);
    }
  }, [open, rendered, closing]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!rendered || closing) return;
    const dialog = dialogRef.current;
    if (dialog) {
      const focusable = dialog.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length > 0 && !dialog.contains(document.activeElement)) {
        focusable[0].focus();
      } else if (!dialog.contains(document.activeElement)) {
        dialog.focus();
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialog) {
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rendered, closing]);

  if (!rendered) return null;

  return (
    <div
      className="modal-backdrop"
      data-closing={closing ? 'true' : undefined}
      onClick={() => {
        if (!closing) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        className={`modal ${wide ? 'modal-wide' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

let lastTooltipClosedAt = 0;

/**
 * Origin-aware tooltip with warm-group instant transition (skips delay & animation on adjacent hovers).
 */
export function Tooltip({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  const [instant, setInstant] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; origin: string }>({
    top: 0,
    left: 0,
    origin: 'bottom center',
  });
  const triggerRef = useRef<HTMLSpanElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const tooltipId = useId();

  const clearOpenTimer = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  };

  useEffect(() => clearOpenTimer, []);

  const show = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const placeBelow = rect.top < 44;
    const left = Math.min(window.innerWidth - 16, Math.max(16, rect.left + rect.width / 2));
    const top = placeBelow ? rect.bottom + 6 : rect.top - 6;
    const origin = placeBelow ? 'top center' : 'bottom center';
    const isWarm = Date.now() - lastTooltipClosedAt < 500;
    setPos({ top, left, origin });
    setInstant(isWarm);

    clearOpenTimer();
    if (isWarm) {
      setVisible(true);
    } else {
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        setVisible(true);
      }, 360);
    }
  };

  const hide = () => {
    clearOpenTimer();
    if (visible) {
      lastTooltipClosedAt = Date.now();
    }
    setVisible(false);
  };

  return (
    <span
      ref={triggerRef}
      className="ui-tooltip-trigger"
      aria-describedby={visible ? tooltipId : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') show();
      }}
      onPointerLeave={hide}
      onPointerDown={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {visible && (
        <span
          id={tooltipId}
          role="tooltip"
          className="ui-tooltip-popup"
          data-instant={instant ? 'true' : undefined}
          style={{
            top: pos.top,
            left: pos.left,
            translate: pos.origin.startsWith('top') ? '-50% 0' : '-50% -100%',
            ['--tooltip-origin' as string]: pos.origin,
          }}
        >
          {label}
        </span>
      )}
    </span>
  );
}

