import * as React from "react";

interface InlineTextProps {
  text: string;
  className?: string;
}

/**
 * Lightweight inline renderer for `code` and **bold** spans inside compact single-line
 * or line-clamped UI rows (work items, skill card descriptions) without block `<p>` tags.
 */
export function InlineText({ text, className }: InlineTextProps) {
  const parts = React.useMemo(() => {
    const nodes: React.ReactNode[] = [];
    const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    const stripOrphanMarkers = (chunk: string) => chunk.replace(/`/g, "").replace(/\*\*/g, "");
    let lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      if (match.index > lastIndex) {
        nodes.push(stripOrphanMarkers(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith("`") && token.endsWith("`")) {
        nodes.push(
          <code
            key={`${match.index}-c`}
            className="rounded bg-secondary px-1 py-0.5 font-mono text-[0.88em] text-foreground"
          >
            {token.slice(1, -1)}
          </code>,
        );
      } else if (token.startsWith("**") && token.endsWith("**")) {
        nodes.push(
          <strong key={`${match.index}-b`} className="font-semibold text-foreground">
            {token.slice(2, -2)}
          </strong>,
        );
      }
      lastIndex = match.index + token.length;
      match = pattern.exec(text);
    }
    if (lastIndex < text.length) {
      nodes.push(stripOrphanMarkers(text.slice(lastIndex)));
    }
    return nodes;
  }, [text]);

  return <span className={className}>{parts}</span>;
}
