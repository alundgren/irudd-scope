import { memo, useEffect, useState } from "react";
import type { CanvasThumbnail } from "../../../../canvas-records/contract.ts";
import { prototypeParts, startScreen } from "../../../../prototype/assemble.ts";
import type { CardPictureProps } from "../views.ts";
import "./style.css";

/**
 * The board's picture of a prototype: its default screen as it first renders, captured
 * offscreen by main. The last thumbnail stays while a newer version is captured; without one
 * the picture says how many screens there are.
 */
export const PrototypePicture = memo(function PrototypePicture({
  tabId,
  cardId,
  version,
  content,
}: CardPictureProps) {
  const [thumbnail, setThumbnail] = useState<CanvasThumbnail | null>(null);
  const [settled, setSettled] = useState(false);
  const parts = prototypeParts(content);
  const shown = parts.screens.find((screen) => screen.name === startScreen(parts));
  const empty = !shown;

  useEffect(() => {
    if (empty) return;
    let current = true;
    setSettled(false);
    window.scope.canvasThumbnail({ tabId, cardId }).then(
      (next) => {
        if (!current) return;
        setThumbnail(next);
        setSettled(true);
      },
      () => current && setSettled(true),
    );
    return () => {
      current = false;
    };
  }, [tabId, cardId, version, empty]);

  if (!shown) return <span className="canvas-card-empty">Empty prototype</span>;
  const count = `${parts.screens.length} ${parts.screens.length === 1 ? "screen" : "screens"}`;
  if (!thumbnail)
    return (
      <span className="canvas-card-empty" aria-busy={!settled}>
        {count}
      </span>
    );
  return (
    <img
      className="prototype-picture"
      src={`data:image/png;base64,${thumbnail.png}`}
      alt={`${shown.title ?? shown.name} screen, ${count}`}
      draggable={false}
    />
  );
});
