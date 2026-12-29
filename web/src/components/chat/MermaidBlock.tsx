import { Check, Code2, Copy, Eye, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

let mermaidSeq = 1;

type MermaidTheme = "dark" | "default";

function currentMermaidTheme(): MermaidTheme {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "default";
}

function summarizeMermaidError(err: unknown): string {
  const raw = err instanceof Error ? err.message : "Mermaid 图表语法无法解析";
  const firstLine =
    raw
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? "语法无法解析";
  return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
}

interface MermaidBlockProps {
  source: string;
}

export function MermaidBlock({ source }: MermaidBlockProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"source" | "diagram">("source");
  const [svg, setSvg] = useState<string | null>(null);
  const [renderedTheme, setRenderedTheme] = useState<MermaidTheme | null>(null);
  const [activeTheme, setActiveTheme] = useState<MermaidTheme>(currentMermaidTheme);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [lockedHeight, setLockedHeight] = useState<number | undefined>();

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      setActiveTheme(currentMermaidTheme());
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  const lockBriefly = () => {
    const h = containerRef.current?.offsetHeight;
    if (h && h > 0) {
      setLockedHeight(h);
      requestAnimationFrame(() => {
        setTimeout(() => setLockedHeight(undefined), 180);
      });
    }
  };

  const handleCopySource = async () => {
    try {
      await navigator.clipboard.writeText(source);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const renderForTheme = async (theme: MermaidTheme) => {
    setLoading(true);
    setError(null);
    try {
      const mod = await import("mermaid");
      const mermaid = mod.default;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme,
      });
      const id = `pipi_mermaid_${mermaidSeq++}`;
      const rendered = await mermaid.render(id, source);
      setSvg(rendered.svg);
      setRenderedTheme(theme);
      setMode("diagram");
    } catch (err) {
      setError(summarizeMermaidError(err));
      setMode("source");
    } finally {
      setLoading(false);
    }
  };

  const handleRender = async () => {
    if (loading) return;
    lockBriefly();
    const theme = currentMermaidTheme();
    if (svg && renderedTheme === theme) {
      setMode("diagram");
      return;
    }
    await renderForTheme(theme);
  };

  // Re-render visible diagrams automatically when the user toggles light/dark mode.
  useEffect(() => {
    if (mode !== "diagram" || loading || renderedTheme === activeTheme) return;
    void renderForTheme(activeTheme);
  }, [activeTheme, mode, loading, renderedTheme]);

  const handleToggleSource = () => {
    lockBriefly();
    setMode("source");
  };

  return (
    <div
      ref={containerRef}
      style={lockedHeight !== undefined ? { minHeight: `${lockedHeight}px` } : undefined}
      className="my-2.5 overflow-hidden rounded-lg border border-border bg-secondary/40"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-secondary/70 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="font-mono">mermaid</span>
        <div className="flex items-center gap-1.5">
          {mode === "diagram" ? (
            <button
              type="button"
              onClick={handleToggleSource}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] hover:bg-card hover:text-foreground cursor-pointer"
            >
              <Code2 className="h-3 w-3" /> 查看源码
            </button>
          ) : (
            <button
              type="button"
              disabled={loading}
              onClick={() => void handleRender()}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-foreground hover:bg-card cursor-pointer"
            >
              {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eye className="h-3 w-3" />}
              {loading ? "渲染中…" : "渲染图表"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopySource()}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] hover:bg-card hover:text-foreground cursor-pointer"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      </div>

      {error && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
          图表语法解析失败，已回退展示源码：{error}
        </div>
      )}

      {mode === "diagram" && svg ? (
        <div
          className="overflow-x-auto bg-card p-3 [&_svg]:mx-auto [&_svg]:max-w-full"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Output is generated by mermaid with securityLevel "strict".
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground">
          <code>{source}</code>
        </pre>
      )}
    </div>
  );
}
