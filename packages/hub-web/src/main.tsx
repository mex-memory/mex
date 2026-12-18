import mascot from "../../../mascot/mex-mascot.svg?no-inline";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { MachineHub } from "./machine/MachineHub";
import { applyTheme } from "./machine/theme";
import "./styles/global.css";

applyTheme();
document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href = mascot;
const queryClient = new QueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <MachineHub />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
