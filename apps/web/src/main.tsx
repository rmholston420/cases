import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.js";
import "./styles/fonts.css";
import "./styles/base.css";

/**
 * TanStack Query owns all server state and durable resources
 * (spec §State management). The active stream is a slice-local
 * reducer — no global state library in Slice 1.
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: true,
      staleTime: 5_000
    }
  }
});

const rootEl = document.getElementById("root");
if (rootEl === null) {
  throw new Error("root element missing");
}
createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>
);
