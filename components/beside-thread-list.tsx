import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalScopeProps } from "../lib/portal-scope";

const HEIGHT_KEY = "project-bots:beside-height";
const COLLAPSED_KEY = "project-bots:beside-collapsed";
const MIN_HEIGHT = 96;
const MIN_LIST_HEIGHT = 160;
const DEFAULT_HEIGHT = 320;

/** BB's sidebar column. BB 0.52 only has the test id; later versions add the attribute. */
const COLUMN_SELECTOR = ':is([data-sidebar-body], [data-testid="app-sidebar-body"])';
/** The scroll area in that column, which holds the selected thread list. */
const LIST_SELECTOR = `${COLUMN_SELECTOR} > [data-sidebar="content"]`;

export type BesideCollapse = { collapsed: boolean; onToggle: () => void };

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Optional client preference
  }
}

/**
 * An element kept directly above BB's thread list. Nothing is replaced: if BB's
 * markup changes, the block is not shown and the thread list is unaffected.
 * Also absent while Project Bots is itself the selected thread list.
 */
function useSidebarHost(): HTMLElement | null {
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.dataset.projectBotsBeside = "";
    element.style.flex = "0 0 auto";
    element.style.minWidth = "0";
    return element;
  });
  const [attached, setAttached] = useState(false);
  useEffect(() => {
    let frame = 0;
    const place = () => {
      frame = 0;
      const list = document.querySelector(LIST_SELECTOR);
      if (!list || list.querySelector("[data-project-bots-list]")) {
        host.remove();
        setAttached(false);
        return;
      }
      if (host.nextElementSibling !== list) list.before(host);
      setAttached(true);
    };
    place();
    // The sidebar remounts on phones and when the layout changes.
    const observer = new MutationObserver(() => {
      frame ||= requestAnimationFrame(place);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      host.remove();
    };
  }, [host]);
  return attached ? host : null;
}

function ResizablePanel({ children }: { children: (collapse: BesideCollapse) => ReactNode }) {
  const [height, setHeight] = useState(() => {
    const value = Number(stored(HEIGHT_KEY));
    return Number.isFinite(value) && value >= MIN_HEIGHT ? value : DEFAULT_HEIGHT;
  });
  const [collapsed, setCollapsed] = useState(() => stored(COLLAPSED_KEY) === "true");
  const [available, setAvailable] = useState(Number.POSITIVE_INFINITY);
  const section = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  const maxHeight = Math.max(MIN_HEIGHT, available - MIN_LIST_HEIGHT);
  const visibleHeight = Math.min(height, maxHeight);

  const resize = (value: number) => {
    const next = Math.round(Math.max(MIN_HEIGHT, Math.min(maxHeight, value)));
    setHeight(next);
    store(HEIGHT_KEY, String(next));
  };
  const onToggle = useCallback(() => setCollapsed((value) => !value), []);
  useEffect(() => store(COLLAPSED_KEY, String(collapsed)), [collapsed]);

  // Always leave room for BB's own list below.
  useEffect(() => {
    const column = section.current?.closest(COLUMN_SELECTOR);
    if (!column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const size = column.getBoundingClientRect().height;
      if (size > 0) setAvailable(size);
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  const endDrag = () => {
    drag.current = null;
  };

  return (
    <section
      ref={section}
      aria-label="Project Bots"
      className="flex min-h-0 flex-col"
      style={{ maxHeight: collapsed ? undefined : visibleHeight }}
    >
      {children({ collapsed, onToggle })}
      {collapsed ? null : (
        <div
          className="pb-beside-resize"
          role="separator"
          tabIndex={0}
          aria-label="Resize Project Bots"
          aria-orientation="horizontal"
          aria-valuemin={MIN_HEIGHT}
          aria-valuemax={Number.isFinite(maxHeight) ? maxHeight : undefined}
          aria-valuenow={visibleHeight}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            drag.current = {
              pointerId: event.pointerId,
              y: event.clientY,
              height: section.current?.getBoundingClientRect().height || visibleHeight,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.pointerId === event.pointerId) resize(start.height + event.clientY - start.y);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onKeyDown={(event) => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            event.stopPropagation();
            resize(visibleHeight + (event.key === "ArrowDown" ? 16 : -16));
          }}
        />
      )}
    </section>
  );
}

/** A collapsible, resizable block above BB's thread list. */
export function BesideThreadList({ children }: { children: (collapse: BesideCollapse) => ReactNode }) {
  const host = useSidebarHost();
  const portalScope = usePortalScopeProps();
  return host
    ? createPortal(
        <div {...portalScope}>
          <ResizablePanel>{children}</ResizablePanel>
        </div>,
        host,
      )
    : null;
}
