import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { APP_ENVIRONMENT, APP_PAGE_TITLE } from "./environment.ts";
import "./styles.css";

document.title = APP_PAGE_TITLE;
document.documentElement.dataset.environment = APP_ENVIRONMENT;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
