import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ChatPanel } from "../plugins/canvas/chat/panel.tsx";
import "./style.css";
import "../plugins/canvas/chat/style.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ChatPanel />
  </StrictMode>,
);
