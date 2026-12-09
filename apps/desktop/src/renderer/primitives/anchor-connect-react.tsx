"use client";

import { createParts } from "@ui-sdk/react/primitive";
import { anchorConnect } from "./anchor-connect.ts";

const {
  Root: AnchorConnect,
  Node: AnchorConnectNode,
  EdgeStrip: AnchorConnectEdgeStrip,
  EndpointHandle: AnchorConnectEndpointHandle,
  Preview: AnchorConnectPreview,
} = createParts(anchorConnect, {
  root: "div",
  node: "div",
  "edge-strip": "div",
  "endpoint-handle": "button",
  preview: "div",
});

export {
  AnchorConnect,
  AnchorConnectEdgeStrip,
  AnchorConnectEndpointHandle,
  AnchorConnectNode,
  AnchorConnectPreview,
};

export { anchorConnectMessage, createAnchorConnect } from "./anchor-connect.ts";
export type {
  AnchorConnect as AnchorConnectApi,
  AnchorConnectBehaviorOptions,
  AnchorConnectDraft,
  AnchorConnectMessage,
  AnchorConnectMode,
  AnchorConnectOptions,
  AnchorConnectReason,
  AnchorConnectState,
  AnchorEndpoint,
  AnchorPoint,
} from "./anchor-connect.ts";
