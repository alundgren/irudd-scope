import { memo } from "react";
import type { CardContent } from "../../contract.ts";
import { prototypeParts } from "./assemble.ts";
import "./style.css";

const LISTED = 6;

/** The board's picture of a prototype: how many screens it has and their names. */
export const PrototypePicture = memo(function PrototypePicture({
  content,
}: {
  content: CardContent;
}) {
  const { screens } = prototypeParts(content);
  if (!screens.length) return <span className="canvas-card-empty">Empty prototype</span>;
  return (
    <div className="prototype-picture">
      <strong>{`${screens.length} ${screens.length === 1 ? "screen" : "screens"}`}</strong>
      <ul>
        {screens.slice(0, LISTED).map((screen) => (
          <li key={screen.name}>{screen.title ?? screen.name}</li>
        ))}
        {screens.length > LISTED && <li>{`${screens.length - LISTED} more`}</li>}
      </ul>
    </div>
  );
});
