import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  AnimatePresence,
  motion,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useSpring,
} from 'motion/react';

export const SPRING_QUICK = {
  type: 'spring' as const,
  duration: 0.24,
  bounce: 0,
};

export const SPRING_SNAPPY = {
  type: 'spring' as const,
  duration: 0.26,
  bounce: 0,
};

export const SPRING_GENTLE = {
  type: 'spring' as const,
  duration: 0.34,
  bounce: 0,
};

const EASE_OUT_FAST = {
  duration: 0.18,
  ease: [0.23, 1, 0.32, 1] as const,
};

const pageVariants = {
  enter: (reduced: boolean) => ({
    opacity: 0.01,
    ...(reduced ? {} : { filter: 'blur(2px)' }),
  }),
  center: {
    opacity: 1,
    filter: 'blur(0px)',
    transitionEnd: { filter: 'none' },
  },
  exit: (reduced: boolean) => ({
    opacity: 0,
    ...(reduced ? {} : { filter: 'blur(1.5px)' }),
  }),
};

const panelVariants = {
  enter: (direction: number) => ({
    opacity: 0.01,
    x: direction >= 0 ? 10 : -10,
  }),
  center: {
    opacity: 1,
    x: 0,
  },
  exit: (direction: number) => ({
    opacity: 0,
    x: direction >= 0 ? -8 : 8,
  }),
};

/**
 * Peer-level blur-masked crossfade between top-level navigation views without ancestor transforms
 * so sticky page headers remain locked cleanly at the top of the scroll container.
 */
export function PageTransition({
  routeKey,
  direction: _direction = 1,
  children,
}: {
  routeKey: string;
  direction?: number;
  children: ReactNode;
}) {
  const prefersReduced = Boolean(useReducedMotion());
  return (
    <AnimatePresence mode="popLayout" initial={false} custom={prefersReduced}>
      <motion.div
        key={routeKey}
        custom={prefersReduced}
        variants={pageVariants}
        initial="enter"
        animate="center"
        exit="exit"
        transition={prefersReduced ? { duration: 0.14 } : EASE_OUT_FAST}
        className="page-pane"
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

/**
 * Directional horizontal slide+settle for subtabs, inspector details, and segmented panels.
 */
export function PanelSwitch({
  panelKey,
  direction = 1,
  className,
  children,
}: {
  panelKey: string;
  direction?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <AnimatePresence mode="popLayout" initial={false} custom={direction}>
      <motion.div
        key={panelKey}
        custom={direction}
        variants={panelVariants}
        initial="enter"
        animate="center"
        exit="exit"
        transition={SPRING_QUICK}
        className={className}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

/**
 * Interruptible critically damped height+origin reveal for conditional banners, results, and drawers.
 */
export function CollapsibleSection({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={{ opacity: 0, height: 0, y: -6 }}
          animate={{ opacity: 1, height: 'auto', y: 0 }}
          exit={{ opacity: 0, height: 0, y: -4 }}
          transition={SPRING_SNAPPY}
          className={className}
          style={{ overflow: 'hidden' }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Renders functional numeric metrics without per-frame React state re-renders. */
export function AnimatedNumber({ value }: { value: number }) {
  return <>{Number.isFinite(value) ? value.toLocaleString() : '—'}</>;
}

/** Smoothly rolls numeric values via DOM textContent without per-frame React re-renders. */
export function SpringNumber({
  value,
  compact = false,
}: {
  value: number;
  compact?: boolean;
}) {
  const prefersReduced = useReducedMotion();
  const ref = useRef<HTMLSpanElement>(null);
  const motionVal = useMotionValue(Number.isFinite(value) ? value : 0);
  const springVal = useSpring(motionVal, { stiffness: 260, damping: 28, mass: 0.8 });

  const format = (v: number) => {
    const n = Math.max(0, Math.round(v));
    if (compact && n >= 1000) {
      return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
    }
    return n.toLocaleString();
  };

  useEffect(() => {
    if (!Number.isFinite(value)) return;
    if (prefersReduced) {
      motionVal.jump(value);
      if (ref.current) ref.current.textContent = format(value);
      return;
    }
    motionVal.set(value);
  }, [value, prefersReduced, motionVal, compact]);

  useMotionValueEvent(springVal, 'change', (latest) => {
    if (ref.current) {
      ref.current.textContent = format(latest);
    }
  });

  return (
    <span ref={ref} style={{ fontVariantNumeric: 'tabular-nums' }}>
      {Number.isFinite(value) ? format(value) : '—'}
    </span>
  );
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
const ARM_CONFIRM_MS = 3500;

/**
 * Dual-mode confirmation button for destructive actions:
 * a normal click arms confirmation for 3.5s (second click executes immediately),
 * while holding for 1.1s confirms in a single gesture.
 */
export function HoldConfirmButton({
  onConfirm,
  label,
  holdingLabel = 'Hold…',
  confirmLabel = 'Confirm?',
  className = 'ghost-btn danger-text',
  disabled = false,
  title,
  icon,
}: {
  onConfirm: () => void;
  label: string;
  holdingLabel?: string;
  confirmLabel?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  icon?: ReactNode;
}) {
  const [holding, setHolding] = useState(false);
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<number | null>(null);
  const armTimerRef = useRef<number | null>(null);
  const holdTriggeredRef = useRef(false);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const clearHoldTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setHolding(false);
  };

  const clearArmTimer = () => {
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
    setArmed(false);
  };

  const resetAll = () => {
    clearHoldTimer();
    clearArmTimer();
    holdTriggeredRef.current = false;
  };

  useEffect(() => resetAll, []);

  useEffect(() => {
    if (disabled) resetAll();
  }, [disabled]);

  const armConfirm = () => {
    if (disabled) return;
    clearArmTimer();
    setArmed(true);
    armTimerRef.current = window.setTimeout(() => {
      armTimerRef.current = null;
      setArmed(false);
    }, ARM_CONFIRM_MS);
  };

  const beginHold = () => {
    if (disabled || timerRef.current !== null || armed) return;
    holdTriggeredRef.current = false;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setHolding(false);
      holdTriggeredRef.current = true;
      clearArmTimer();
      onConfirmRef.current();
    }, HOLD_CONFIRM_MS);
  };

  const handleClick = () => {
    if (disabled) return;
    if (holdTriggeredRef.current) {
      holdTriggeredRef.current = false;
      return;
    }
    if (armed) {
      resetAll();
      onConfirmRef.current();
      return;
    }
    armConfirm();
  };

  const activeVisual = holding || armed;
  const activeText = armed ? confirmLabel : holdingLabel;

  return (
    <button
      type="button"
      className={`${className} hold-confirm-btn`}
      data-holding={holding ? 'true' : undefined}
      data-armed={armed ? 'true' : undefined}
      disabled={disabled}
      title={title}
      aria-label={title ? `${title}` : `${label}`}
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        beginHold();
      }}
      onPointerUp={clearHoldTimer}
      onPointerLeave={clearHoldTimer}
      onPointerCancel={clearHoldTimer}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && (armed || holding)) {
          e.preventDefault();
          resetAll();
        } else if ((e.key === ' ' || e.key === 'Enter') && !e.repeat && !armed) {
          beginHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          clearHoldTimer();
        }
      }}
      onBlur={resetAll}
    >
      <span className="hold-confirm-fill" aria-hidden="true" />
      <span className="hold-confirm-content">
        <SwapButtonLabel
          active={activeVisual}
          idleIcon={icon}
          activeIcon={icon}
          idleLabel={label}
          activeLabel={activeText}
        />
      </span>
    </button>
  );
}

/**
 * Interruptible, focus-trapped modal dialog with spring arrival/exit and translucent backdrop blur.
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
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else if (previousFocusRef.current) {
      previousFocusRef.current.focus();
      previousFocusRef.current = null;
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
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
  }, [open]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={SPRING_QUICK}
          onClick={onClose}
        >
          <motion.div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            tabIndex={-1}
            className={`modal ${wide ? 'modal-wide' : ''}`}
            initial={{ opacity: 0, scale: 0.955, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.965, y: 8 }}
            transition={SPRING_SNAPPY}
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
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

