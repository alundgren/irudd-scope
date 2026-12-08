import { useState } from "react";
import { Hold, Story } from "../../renderer/storybook/story.tsx";
import { BoardBar } from "./board-bar.tsx";
import { BoardToolbar } from "./board-toolbar.tsx";
import { CardFrame } from "./card-frame.tsx";
import type { BoardCard, CanvasCardRow } from "./contract.ts";
import "./style.css";
import "./cards/prototype/style.css";

// Invented diagrams. No card here is stored, and nothing on these boards is saved.
const DIAGRAM: CanvasCardRow = {
  type: "boxes",
  typeVersion: 1,
  version: 1,
  content: {
    desktop0: { type: "box", x: 0, y: 0, w: 150, h: 70, text: "Desktop", z: "a" },
    hubhub00: { type: "box", kind: "queue", x: 240, y: 0, w: 150, h: 70, text: "Hub", z: "b" },
    remote00: { type: "box", x: 480, y: 0, w: 150, h: 70, text: "Remote", z: "c" },
    storedb0: {
      type: "box",
      kind: "database",
      x: 240,
      y: 150,
      w: 150,
      h: 90,
      text: "SQLite",
      z: "d",
    },
    link0001: {
      type: "connector",
      from: { id: "desktop0", rx: 1, ry: 0.5 },
      to: { id: "hubhub00", rx: 0, ry: 0.5 },
      label: "opens",
      z: "e",
    },
    link0002: {
      type: "connector",
      from: { id: "remote00", rx: 0, ry: 0.5 },
      to: { id: "hubhub00", rx: 1, ry: 0.5 },
      label: "publishes",
      z: "f",
    },
    link0003: {
      type: "connector",
      from: { id: "hubhub00", rx: 0.5, ry: 1 },
      to: { id: "storedb0", rx: 0.5, ry: 0 },
      z: "g",
    },
  },
};
const EMPTY: CanvasCardRow = { type: "boxes", typeVersion: 1, version: 1, content: {} };
const card = (title: string, x: number, y: number, w: number, h: number): BoardCard => ({
  type: "boxes",
  title,
  x,
  y,
  w,
  h,
  z: "a",
});
const CARDS: Record<string, { card: BoardCard; row: CanvasCardRow }> = {
  handshake: { card: card("Pairing handshake", 28, 76, 330, 210), row: DIAGRAM },
  retention: { card: card("Retention states", 396, 96, 220, 150), row: EMPTY },
};

// A drawn stand-in for a prototype's captured screen, inlined so nothing is fetched.
const SCREEN = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect width="320" height="200" rx="6" fill="#fff"/><rect width="320" height="34" fill="#e9edf2"/><rect x="14" y="11" width="90" height="12" rx="3" fill="#8793a3"/><rect x="14" y="52" width="180" height="16" rx="3" fill="#1b1a16"/><rect x="14" y="80" width="292" height="8" rx="3" fill="#c5ccd6"/><rect x="14" y="96" width="250" height="8" rx="3" fill="#c5ccd6"/><rect x="14" y="112" width="270" height="8" rx="3" fill="#c5ccd6"/><rect x="14" y="146" width="96" height="30" rx="5" fill="#2f6fd0"/><rect x="122" y="146" width="96" height="30" rx="5" fill="#e9edf2"/></svg>`,
)}`;

function Board({ selected: initial, grips = true }: { selected?: string; grips?: boolean }) {
  const [selected, setSelected] = useState(initial);
  const [zoom, setZoom] = useState(1);
  return (
    <div className="canvas-view story-canvas">
      <div className="canvas-board-view">
        <BoardToolbar
          name="Hub pairing redesign"
          onRename={() => {}}
          history={{ canUndo: true, canRedo: false, undoLabel: "Move Pairing handshake" }}
          selected={selected ? 1 : 0}
          onAdd={() => {}}
          onStep={() => {}}
          onOpen={() => {}}
          onRestack={() => {}}
          onDelete={() => {}}
        />
        <div
          className="canvas-surface"
          aria-label="Canvas board"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setSelected(undefined);
          }}
        >
          <div className="canvas-layer">
            {Object.entries(CARDS).map(([id, entry]) => (
              <CardFrame
                key={id}
                id={id}
                tabId="storybook"
                card={entry.card}
                row={entry.row}
                zoom={1}
                visible
                selected={selected === id}
                editable={grips}
                onSelect={(next) => setSelected(next)}
                adjust={(_id, frame) => frame}
                onGestureEnd={() => {}}
                onFrame={() => {}}
                onRename={() => {}}
                onOpen={() => {}}
              />
            ))}
          </div>
        </div>
        <BoardBar
          zoom={zoom}
          editable
          onZoom={(direction) =>
            setZoom((value) => Math.min(4, Math.max(0.25, value + direction * 0.25)))
          }
          onFit={() => setZoom(1)}
          onArrange={() => {}}
        />
      </div>
    </div>
  );
}

export function CanvasStories() {
  return (
    <>
      <Story
        title="Board with a selected card"
        note="Bone title plate and frame held back toward putty, with four brass grips. The other card is plain iron."
        surface="plain"
        flush
        wide
      >
        <Board selected="handshake" />
      </Story>
      <Story title="Unselected iron cards" note="Nothing selected" surface="plain" flush wide>
        <Board />
      </Story>
      <Story
        title="Tool plates under the pointer"
        note="Flush tools on aluminium, hovered"
        surface="plain"
        flush
        wide
      >
        <Hold hover=".canvas-toolbar .fm-btn--flush:not(:disabled), .canvas-bar .fm-btn:first-child">
          <Board selected="retention" />
        </Hold>
      </Story>
      <Story
        title="HTML preview card with a Dymo tag"
        note="A specimen of the card's classes. Cards on real boards carry no tag yet."
        surface="mat"
      >
        <div className="story-card-specimen">
          <div className="canvas-card" style={{ width: 300, height: 220 }}>
            <div className="canvas-card-title">
              <span>Remote status chip</span>
              <span className="fm-dymo">build-box</span>
            </div>
            <div className="canvas-card-body">
              <img className="prototype-picture" src={SCREEN} alt="Status screen, 1 screen" />
            </div>
          </div>
        </div>
      </Story>
      <Story
        title="Floating zoom toolbar"
        note="Aluminium plate with an iron readout"
        surface="mat"
      >
        <div className="story-bar-specimen">
          <BoardBar zoom={1} editable onZoom={() => {}} onFit={() => {}} onArrange={() => {}} />
        </div>
      </Story>
    </>
  );
}
