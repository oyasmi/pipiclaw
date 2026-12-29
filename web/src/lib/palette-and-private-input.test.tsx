import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MermaidBlock } from "@/components/chat/MermaidBlock";
import { PrivateInputCard } from "@/components/chat/PrivateInputCard";
import { filterPaletteActions } from "@/lib/console-actions";
import { splitMarkdownByMermaid } from "@/lib/markdown";

describe("PrivateInputCard", () => {
  it("masks by default, blocks collapsing multiline with newline, and never persists draft to localStorage", () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "pin_1",
          conversationId: "conv_1",
          desk: "default",
          destination: "/tmp/secret.env",
          purpose: "写入测试密钥",
          status: "waiting",
          createdAt: Date.now(),
          expiresAt: Date.now() + 600_000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const storageSpy = typeof Storage !== "undefined" ? vi.spyOn(Storage.prototype, "setItem") : null;
    render(
      <PrivateInputCard
        meta={{
          requestId: "pin_1",
          resolvedPath: "/tmp/secret.env",
          purpose: "写入测试密钥",
          status: "waiting",
          expiresAt: Date.now() + 600_000,
        }}
      />,
    );

    const input = screen.getByLabelText("私密内容") as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "多行输入" }));
    const textarea = screen.getByLabelText("私密内容") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "line1\nline2" } });
    // Attempting to switch back to single-line with newline keeps textarea intact.
    fireEvent.click(screen.getByRole("button", { name: "切回单行" }));
    expect(screen.getByLabelText("私密内容").tagName).toBe("TEXTAREA");
    if (storageSpy) expect(storageSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe("CommandPalette filtering and Mermaid lazy segments", () => {
  it("filters actions by title/subtitle/keyword while preserving disabledReason", () => {
    const actions = [
      { id: "a", group: "conversation" as const, title: "新建对话", run: () => undefined },
      {
        id: "b",
        group: "conversation" as const,
        title: "压缩上下文",
        disabledReason: "回合运行中",
        run: () => undefined,
      },
    ];
    const hits = filterPaletteActions(actions, "压缩");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.disabledReason).toBe("回合运行中");
  });

  it("splits markdown around mermaid fences without auto-rendering", () => {
    const md = "前文\n\n```mermaid\ngraph TD\n  A-->B\n```\n\n后文";
    const segments = splitMarkdownByMermaid(md);
    expect(segments).toHaveLength(3);
    expect(segments[1]).toEqual({ kind: "mermaid", source: "graph TD\n  A-->B" });

    render(<MermaidBlock source="graph TD\n  A-->B" />);
    expect(screen.getByRole("button", { name: "渲染图表" })).toBeTruthy();
    expect(screen.getByText(/A-->B/)).toBeTruthy();
  });
});
