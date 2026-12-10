import type { AnchorConnectDraft } from "../../../../renderer/primitives/anchor-connect.ts";
import type { NodeEvents } from "./box-node.tsx";
import { BoxNode } from "./box-node.tsx";
import type { BoxesContent } from "./contract.ts";
import { ConnectorLabels, ConnectorLayer, type LineEvents } from "./connector-layer.tsx";
import { ghostOfConnect } from "./gestures.ts";
import { areas, type Guide } from "./geometry.ts";

/** Everything drawn in content coordinates: connectors, boxes, the new-box preview and guides. */
export function DiagramLayer({
  view,
  content,
  selected,
  typing,
  labeling,
  connectDraft,
  drawingId,
  guides,
  highlighted,
  zoom,
  editable,
  interactive,
  node,
  line,
}: {
  /** The diagram with the current gesture's draft applied. */
  view: BoxesContent;
  /** The diagram before the gesture. */
  content: BoxesContent;
  selected: string | undefined;
  typing: string | undefined;
  labeling: string | undefined;
  connectDraft: AnchorConnectDraft | null;
  drawingId: string | undefined;
  guides: readonly Guide[];
  highlighted: readonly string[] | undefined;
  zoom: number;
  editable: boolean;
  interactive: boolean;
  node: NodeEvents;
  line: LineEvents;
}) {
  const ghost = ghostOfConnect(connectDraft, content, zoom);
  const candidate = connectDraft?.to?.boxId;
  const source = connectDraft?.from.boxId;
  return (
    <>
      <ConnectorLayer
        content={view}
        selected={selected}
        highlighted={highlighted}
        connectDraft={connectDraft}
        zoom={zoom}
        editable={editable}
        interactive={interactive}
        on={line}
      />
      {areas(view).map(([id, area]) => (
        <BoxNode
          key={id}
          id={id}
          area={area}
          selected={id === selected}
          highlighted={highlighted?.includes(id) ?? false}
          typing={typing === id}
          target={id === candidate && id !== source}
          tools={editable && id === selected && !typing && !drawingId}
          interactive={interactive}
          drawing={id === drawingId}
          editable={editable}
          on={node}
        />
      ))}
      {ghost && (
        <div
          className="boxes-ghost"
          style={{
            left: ghost.rect.x,
            top: ghost.rect.y,
            width: ghost.rect.w,
            height: ghost.rect.h,
          }}
        />
      )}
      <ConnectorLabels content={view} labeling={labeling} on={line} onPick={line.select} />
      {[...guides, ...(ghost?.guides ?? [])].map((guide) => (
        <div
          key={`${guide.axis}${guide.at}`}
          className={`boxes-guide boxes-guide-${guide.axis}`}
          data-guide={guide.axis}
          style={
            guide.axis === "x"
              ? { left: guide.at, borderLeftWidth: 1 / zoom }
              : { top: guide.at, borderTopWidth: 1 / zoom }
          }
        />
      ))}
    </>
  );
}
