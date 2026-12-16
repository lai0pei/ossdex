import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import ErrorBoundary from "./ErrorBoundary";
import { HttpError, isTransient } from "./api";
import "./styles.css";
import "./paper/base.css";
import "./paper/shell.css";
import "./paper/browse.css";
import "./paper/discover.css";
import "./paper/chapters.css";
import "./paper/dialogs.css";

const MAX_RETRIES = 4;

const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60 * 60_000, // data refreshes daily; an hour keeps long-open tabs from going stale
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      // A busy server (503/429) or a dropped connection usually clears up within seconds, so ride it
      // out quietly; a 4xx means the request itself is wrong and retrying will not help.
      retry: (failures, err) => isTransient(err) && failures < MAX_RETRIES,
      // Honour the server's Retry-After, else back off exponentially; jitter keeps the page's
      // parallel requests from all coming back at the same instant.
      retryDelay: (attempt, err) => {
        const hinted = err instanceof HttpError && err.retryAfter ? err.retryAfter * 1000 : null;
        const base = hinted ?? Math.min(1000 * 2 ** attempt, 8000);
        return Math.min(base, 10_000) + Math.random() * 500;
      },
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
