import { memo, useId, type PointerEvent } from "react";
import type { AnchorConnectDraft } from "../../../../renderer/primitives/anchor-connect.ts";
import { AnchorConnectEndpointHandle } from "../../../../renderer/primitives/anchor-connect-react.tsx";
import { MAX_TEXT, type BoxRecord, type BoxesContent, type ConnectorRecord } from "./contract.ts";
import { connectorEnds, endpointPoint, ghostOfConnect } from "./gestures.ts";
import { connectorPath, connectors, curve, resolve, type Point } from "./geometry.ts";
import { ArrowTip } from "./outline.tsx";

export type LineEvents = {
  select: (event: PointerEvent, id: string) => void;
  label: (id: string, text: string) => void;
  finishLabel: () => void;
};

const Line = memo(function Line({
  id,
  connector,
  from,
  to,
  selected,
  highlighted,
  tip,
  on,
}: {
  id: string;
  connector: ConnectorRecord;
  from: BoxRecord;
  to: BoxRecord;
  selected: boolean;
  highlighted: boolean;
  tip: string;
  on: LineEvents;
}) {
  const path = curve(
    resolve(connector.from, from),
    resolve(connector.to, to),
    connector.from,
    connector.to,
  );
  return (
    <g data-connector-id={id}>
      <path
        className={`boxes-line${selected ? " boxes-line-selected" : ""}${highlighted ? " boxes-line-agent" : ""}`}
        data-tone={connector.tone}
        data-dashed={connector.dashed ? "true" : undefined}
        d={path.d}
        markerStart={connector.arrowStart ? `url(#${tip})` : undefined}
        markerEnd={connector.arrowEnd === false ? undefined : `url(#${tip})`}
      />
      <path
        className="boxes-line-hit"
        d={path.d}
        role="button"
        aria-label={`Connector ${connector.label || ""}`.trim()}
        onPointerDown={(event) => on.select(event, id)}
      />
    </g>
  );
});

const center = (r: { x: number; y: number; w: number; h: number }) => ({
  x: r.x + r.w / 2,
  y: r.y + r.h / 2,
});

function Preview({
  connectDraft,
  content,
  zoom,
  tip,
}: {
  connectDraft: AnchorConnectDraft | null;
  content: BoxesContent;
  zoom: number;
  tip: string;
}) {
  if (!connectDraft) return null;
  if (connectDraft.mode === "reattach" && connectDraft.connectorId && connectDraft.end) {
    const connector = content[connectDraft.connectorId];
    if (connector?.type !== "connector") return null;
    const fixedPt = endpointPoint(connectDraft.from, content);
    const movingPt = connectDraft.to ? endpointPoint(connectDraft.to, content) : connectDraft.point;
    const movingFrom = connectDraft.end === "from";
    const startPt = movingFrom ? movingPt : fixedPt;
    const endPt = movingFrom ? fixedPt : movingPt;
    const startAnchor = movingFrom ? (connectDraft.to ?? undefined) : connectDraft.from;
    const endAnchor = movingFrom ? connectDraft.from : (connectDraft.to ?? undefined);
    const line = curve(startPt, endPt, startAnchor, endAnchor);
    return (
      <path
        className="boxes-line boxes-line-selected"
        d={line.d}
        markerStart={connector.arrowStart ? `url(#${tip})` : undefined}
        markerEnd={connector.arrowEnd === false ? undefined : `url(#${tip})`}
      />
    );
  }
  const source = content[connectDraft.from.boxId];
  if (source?.type !== "box") return null;
  const start = resolve(
    { id: connectDraft.from.boxId, rx: connectDraft.from.rx, ry: connectDraft.from.ry },
    source,
  );
  const ghost = ghostOfConnect(connectDraft, content, zoom);
  let end: Point | undefined;
  let endAnchor: { rx: number; ry: number } | undefined;
  if (ghost) {
    const temporary = { ...content, $ghost: { type: "box" as const, ...ghost.rect, z: "0" } };
    const middle = { boxId: "$ghost", rx: 0.5, ry: 0.5, ...center(ghost.rect) };
    const [, anchor] = connectorEnds(connectDraft.from, middle, temporary as BoxesContent);
    endAnchor = anchor;
    end = resolve(anchor, temporary.$ghost);
  } else if (connectDraft.to) {
    end = endpointPoint(connectDraft.to, content);
    endAnchor = connectDraft.to;
  } else if (connectDraft.mode !== "keyboard") {
    end = connectDraft.point;
  }
  return (
    <>
      {end && (
        <path
          className="boxes-line boxes-line-preview"
          d={curve(start, end, connectDraft.from, endAnchor).d}
          markerEnd={`url(#${tip})`}
        />
      )}
      <circle className="boxes-line-start" cx={start.x} cy={start.y} r={7 / zoom} />
    </>
  );
}

/** Connectors as SVG under the text layer, with their ends while one is selected. */
export function ConnectorLayer({
  content,
  selected,
  highlighted,
  connectDraft,
  zoom,
  editable,
  interactive,
  on,
}: {
  content: BoxesContent;
  selected: string | undefined;
  highlighted: readonly string[] | undefined;
  connectDraft: AnchorConnectDraft | null;
  zoom: number;
  editable: boolean;
  interactive: boolean;
  on: LineEvents;
}) {
  const tip = `boxes-tip${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const chosen = selected ? content[selected] : undefined;
  const path = chosen?.type === "connector" ? connectorPath(chosen, content) : undefined;
  const reattachingId = connectDraft?.mode === "reattach" ? connectDraft.connectorId : undefined;
  return (
    <>
      <svg className="boxes-lines" aria-label="Connectors">
        <defs>
          <ArrowTip id={tip} />
        </defs>
        {connectors(content).map(([id, connector]) => {
          if (id === reattachingId) return null;
          const from = content[connector.from.id];
          const to = content[connector.to.id];
          if (from?.type !== "box" || to?.type !== "box") return null;
          return (
            <Line
              key={id}
              id={id}
              connector={connector}
              from={from}
              to={to}
              selected={id === selected}
              highlighted={highlighted?.includes(id) ?? false}
              tip={tip}
              on={on}
            />
          );
        })}
        <Preview connectDraft={connectDraft} content={content} zoom={zoom} tip={tip} />
      </svg>
      {interactive &&
        editable &&
        chosen?.type === "connector" &&
        path &&
        (["from", "to"] as const).map((which) => {
          const box = content[chosen[which].id];
          if (box?.type !== "box") return null;
          const other = chosen[which === "from" ? "to" : "from"];
          const at = resolve(chosen[which], box);
          // Keep handles mounted during a reattach drag so Chromium preserves pointer capture.
          const hidden = Boolean(connectDraft);
          return (
            <AnchorConnectEndpointHandle
              key={which}
              id={`${selected}-${which}`}
              connector={selected!}
              end={which}
              fixedBox={other.id}
              fixedRx={other.rx}
              fixedRy={other.ry}
              className="boxes-line-end"
              data-end={which}
              aria-label={which === "from" ? "Reattach connector start" : "Reattach connector end"}
              aria-hidden={hidden || undefined}
              tabIndex={hidden ? -1 : undefined}
              style={{
                left: at.x,
                top: at.y,
                visibility: hidden ? "hidden" : undefined,
                pointerEvents: hidden ? "none" : undefined,
              }}
              onPointerDown={(event) => event.stopPropagation()}
            />
          );
        })}
    </>
  );
}

/** Connector labels as text, and the label field while one is being typed. */
export function ConnectorLabels({
  content,
  labeling,
  on,
  onPick,
}: {
  content: BoxesContent;
  labeling: string | undefined;
  on: LineEvents;
  onPick: (event: PointerEvent, id: string) => void;
}) {
  return connectors(content).map(([id, connector]) => {
    if (!connector.label && labeling !== id) return null;
    const path = connectorPath(connector, content);
    if (!path) return null;
    const style = { left: path.middle.x, top: path.middle.y };
    if (labeling === id)
      return (
        <input
          key={id}
          className="boxes-line-field"
          aria-label="Connector label"
          placeholder="Connector label"
          autoFocus
          data-autofocus=""
          maxLength={MAX_TEXT}
          style={style}
          value={connector.label ?? ""}
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => on.label(id, event.currentTarget.value)}
          onBlur={on.finishLabel}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter" || event.key === "Escape") {
              event.preventDefault();
              on.finishLabel();
            }
          }}
        />
      );
    return (
      <div
        key={id}
        className="boxes-line-label"
        data-tone={connector.tone}
        style={style}
        onPointerDown={(event) => onPick(event, id)}
      >
        {connector.label}
      </div>
    );
  });
}
