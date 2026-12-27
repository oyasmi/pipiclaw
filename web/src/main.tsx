import { Component, type ErrorInfo, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { registerConsoleServiceWorker } from "@/lib/pwa";
import { App } from "./App";
import "./styles/tokens.css";
import "./styles/markdown.css";

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Web Workbench render failed:", error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full w-full items-center justify-center bg-background p-6 text-foreground">
          <div className="w-full max-w-md space-y-3 rounded-xl border border-border bg-card p-6 shadow-sm">
            <h1 className="text-base font-medium">界面渲染出现异常</h1>
            <p className="break-words text-xs text-muted-foreground">
              {this.state.error.message || "发生了未预期的界面错误，请重新加载页面。"}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              重新加载
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

registerConsoleServiceWorker();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <TooltipProvider delayDuration={120}>
        <App />
      </TooltipProvider>
    </ErrorBoundary>
  </StrictMode>,
);
