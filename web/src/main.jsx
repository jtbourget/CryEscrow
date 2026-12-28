import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App.jsx";
import { listDeals, loadSamples } from "./engine.js";

// ?demo in the URL seeds sample deals on a fresh browser, handy for sharing a walkthrough.
if (new URLSearchParams(window.location.search).has("demo") && listDeals().length === 0) loadSamples();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>
);
