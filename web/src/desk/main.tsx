import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./desk.css";
import { DeskApp } from "./desk-app.tsx";

createRoot(document.getElementById("root")!).render(<DeskApp />);
