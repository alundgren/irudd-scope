import { useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";

/** One page of the Storybook: specimens of related controls in their real markup. */
export type StoryChapter = {
  id: string;
  title: string;
  summary: string;
  Stories: ComponentType;
};

/** The material a specimen stands on, which also picks light or dark lettering. */
export type Surface = "aluminium" | "putty" | "iron" | "mat" | "bench" | "paper" | "plain";
const SURFACE_ROLES: Record<Surface, string> = {
  aluminium: "fm-light",
  putty: "fm-light",
  iron: "fm-dark",
  mat: "fm-dark",
  bench: "fm-dark",
  paper: "",
  plain: "",
};

/** A named specimen on its surface. `wide` gives it the full width of the chapter. */
export function Story({
  title,
  note,
  surface = "iron",
  wide,
  flush,
  children,
}: {
  title: string;
  note?: string;
  surface?: Surface;
  wide?: boolean;
  /** Drops the stage's padding for specimens that bring their own edges, such as the strip. */
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <figure className="story" data-wide={wide || undefined}>
      <figcaption>
        <strong>{title}</strong>
        {note && <span>{note}</span>}
      </figcaption>
      <div
        className={`story-stage ${SURFACE_ROLES[surface]}`}
        data-surface={surface}
        data-flush={flush || undefined}
      >
        {children}
      </div>
    </figure>
  );
}

/** A row of specimens that belong together on one stage. */
export function StoryRow({ children }: { children: ReactNode }) {
  return <div className="story-row">{children}</div>;
}

type Held = "hover" | "focus" | "focusWithin" | "active";
const HELD_CLASSES: Record<Held, string[]> = {
  hover: ["story-hover"],
  focus: ["story-focus", "story-focus-visible"],
  focusWithin: ["story-focus-within"],
  active: ["story-active"],
};

/**
 * Holds the elements inside it that match a selector in a pointer or keyboard state, so a
 * real component can be shown hovered or focused without anyone pointing at it.
 */
export function Hold({
  children,
  ...selectors
}: Partial<Record<Held, string>> & { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const key = JSON.stringify(selectors);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const hold = () => {
      for (const [state, selector] of Object.entries(JSON.parse(key) as Record<Held, string>))
        for (const match of element.querySelectorAll(selector))
          match.classList.add(...HELD_CLASSES[state as Held]);
    };
    hold();
    // The specimen can draw again and replace the elements that were held.
    const redraws = new MutationObserver(hold);
    redraws.observe(element, { childList: true, subtree: true });
    return () => redraws.disconnect();
  }, [key]);
  return (
    <div ref={root} className="contents">
      {children}
    </div>
  );
}
