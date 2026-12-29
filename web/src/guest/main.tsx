import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./guest.css";
import { GuestApp } from "./guest-app.tsx";
import { readInviteToken } from "./token.ts";

// Another invite link in the same tab changes only the fragment. The browser does not reload.
window.addEventListener("hashchange", () => window.location.reload());

createRoot(document.getElementById("root")!).render(<GuestApp token={readInviteToken()} />);
