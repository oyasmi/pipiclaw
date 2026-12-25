import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "@/components/chat/Composer";
import { MessageTimeline } from "@/components/chat/MessageTimeline";
import { TooltipProvider } from "@/components/ui/tooltip";
import { renderSafeMarkdown } from "@/lib/markdown";
import { type ChatStreamState, reduceStreamEvent } from "@/lib/stream-reducer";

describe("Web Console frontend core units", () => {
  it("sanitizes XSS vectors in Markdown while preserving safe fenced code blocks and links", () => {
    const html = renderSafeMarkdown(
      '# Title\n\n<script>alert("xss")</script><img src=x onerror="alert(1)">\n\n```ts\nconst x = 1;\n```\n',
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).toContain("pipi-code-copy");
    expect(html).toContain("Title");
  });

  it("merges streaming text, reasoning, tool calls, attachments, and steer transitions idempotently", () => {
    let state: ChatStreamState = { items: [], activeResponseId: null, streaming: false };
    state = reduceStreamEvent(state, { type: "response.created", response: { id: "resp_1", status: "in_progress" } });
    expect(state.streaming).toBe(true);
    expect(state.activeResponseId).toBe("resp_1");

    state = reduceStreamEvent(state, {
      type: "response.output_item.added",
      item: { id: "rs_1", type: "reasoning", status: "in_progress", summary: [] },
    });
    state = reduceStreamEvent(state, {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_1",
      delta: "step 1",
    });
    state = reduceStreamEvent(state, {
      type: "response.output_item.added",
      item: { id: "msg_1", type: "message", role: "assistant", phase: "final_answer", status: "in_progress", content: [] },
    });
    state = reduceStreamEvent(state, { type: "response.output_text.delta", item_id: "msg_1", delta: "Hello " });
    state = reduceStreamEvent(state, { type: "response.output_text.delta", item_id: "msg_1", delta: "World" });
    expect(state.items.find((i) => i.id === "msg_1")?.content?.[0]?.text).toBe("Hello World");

    // Steered incomplete keeps streaming active for successor response
    state = reduceStreamEvent(state, {
      type: "response.incomplete",
      response: { id: "resp_1", incomplete_details: { reason: "steered" } },
    });
    expect(state.streaming).toBe(true);

    // Completed terminal event settles streaming and upserts without duplicating
    state = reduceStreamEvent(state, {
      type: "response.completed",
      response: {
        id: "resp_1",
        output: [
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            phase: "final_answer",
            status: "completed",
            content: [{ type: "output_text", text: "Hello World" }],
          },
        ],
      },
    });
    expect(state.streaming).toBe(false);
    expect(state.items.filter((i) => i.id === "msg_1")).toHaveLength(1);

    // The completed activity summary must still expose both the reasoning and the tool output.
    const { unmount } = render(
      <MessageTimeline
        desk="default"
        loading={false}
        streaming={false}
        onPreviewDocument={vi.fn()}
        items={[
          { type: "reasoning", id: "reason", status: "completed", summary: [{ type: "summary_text", text: "plan" }] },
          { type: "mcp_call", id: "call", status: "completed", name: "read", output: "result" },
        ]}
      />,
    );
    expect(screen.queryByText("plan")).toBeNull();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("plan")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("result")).toBeVisible();
    unmount();
  });

  it("shows slash command autocomplete from catalog and keeps Composer active with Steer/Stop while busy", () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onStop = vi.fn();
    const commands = {
      builtIn: [
        { name: "status", description: "显示运行状态", availableWhileBusy: true },
        { name: "tasks", description: "管理后台长程任务", availableWhileBusy: true },
      ],
      session: [{ name: "compact", description: "压缩上下文", availableWhileBusy: false }],
    };

    const { rerender } = render(
      <TooltipProvider>
        <Composer
          welcomeDesk="default"
          conversationId="conv_1"
          busy={false}
          commands={commands}
          onSend={onSend}
          onStop={onStop}
        />
      </TooltipProvider>,
    );

    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "/ta" } });
    expect(screen.getByRole("listbox", { name: "斜杠命令补全" })).toBeInTheDocument();
    expect(screen.getByText("/tasks")).toBeInTheDocument();

    // Busy mode keeps textbox enabled and surfaces Stop + Steer buttons
    rerender(
      <TooltipProvider>
        <Composer conversationId="conv_1" busy={true} commands={commands} onSend={onSend} onStop={onStop} />
      </TooltipProvider>,
    );
    expect(screen.getByRole("textbox")).toBe(textarea);
    expect(textarea).toHaveValue("/ta");
    expect(textarea).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /停止/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /插话引导/ })).toBeInTheDocument();
  });
});
