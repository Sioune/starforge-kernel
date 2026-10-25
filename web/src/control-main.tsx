import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ControlApp } from "./control-app.tsx";
import "./control.css";

document.title = "控制面 · 星火内核";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ControlApp />
  </StrictMode>,
);
