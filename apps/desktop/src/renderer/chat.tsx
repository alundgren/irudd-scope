import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ChatPanel } from "../card-chat/panel.tsx";
import "./style.css";
import "../card-chat/style.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ChatPanel />
  </StrictMode>,
);
