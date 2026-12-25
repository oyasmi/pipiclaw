import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "@/components/chat/Composer";
import { MessageTimeline } from "@/components/chat/MessageTimeline";
import { ThreeColumnFrame } from "@/components/layout/ThreeColumnFrame";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  collapseToolNames,
  eventActionLabelZh,
  failureKindLabelZh,
  formatDurationZh,
  formatEventReasonZh,
  formatSkillDiagnosticMessageZh,
  memorySourceLabelZh,
} from "@/lib/labels";
import { renderSafeMarkdown } from "@/lib/markdown";
import { type ChatStreamState, reduceStreamEvent } from "@/lib/stream-reducer";
import { useSplitPane } from "@/lib/use-split-pane";
import { formatRelativeTimeZh } from "@/lib/utils";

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

  it("merges consecutive reasoning and tool items into one activity group and renders Markdown in reasoning", () => {
    render(
      <MessageTimeline
        desk="default"
        loading={false}
        streaming={false}
        onPreviewDocument={vi.fn()}
        items={[
          { type: "reasoning", id: "r1", status: "completed", summary: [{ type: "summary_text", text: "**First thought**" }] },
          { type: "mcp_call", id: "t1", status: "completed", name: "read", output: "out1" },
          { type: "reasoning", id: "r2", status: "completed", summary: [{ type: "summary_text", text: "Second thought" }] },
          { type: "mcp_call", id: "t2", status: "completed", name: "bash", output: "out2" },
        ]}
      />,
    );

    const toggle = screen.getByRole("button", { name: /工具调用（2 次）/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    const strong = screen.getByText("First thought");
    expect(strong.tagName).toBe("STRONG");
    expect(screen.getByText("Second thought")).toBeVisible();
  });

  it("restores desktop sidebar state when resizing mobile back to desktop", () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const onLeftOpenChange = vi.fn();
    const onRightOpenChange = vi.fn();

    const { rerender } = render(
      <ThreeColumnFrame
        leftOpen={true}
        onLeftOpenChange={onLeftOpenChange}
        rightOpen={false}
        onRightOpenChange={onRightOpenChange}
        rightFullscreen={false}
        sidebar={<div>nav</div>}
        main={<div>main</div>}
        inspector={<div>inspector</div>}
      />,
    );

    act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(onLeftOpenChange).toHaveBeenLastCalledWith(false);

    act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(onLeftOpenChange).toHaveBeenLastCalledWith(true);

    act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
      window.dispatchEvent(new Event("resize"));
    });
    rerender(
      <ThreeColumnFrame
        leftOpen={true}
        onLeftOpenChange={onLeftOpenChange}
        rightOpen={true}
        onRightOpenChange={onRightOpenChange}
        rightFullscreen={false}
        sidebar={<div>nav</div>}
        main={<div>main</div>}
        inspector={<div>inspector</div>}
      />,
    );
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onRightOpenChange).toHaveBeenCalledWith(false);

    Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
  });

  it("formats Chinese labels, durations, relative times, and collapsed tool counts", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    expect(formatRelativeTimeZh(nowSec - 50)).toBe("刚刚");
    expect(formatRelativeTimeZh(nowSec - 120)).toBe("2 分钟前");
    expect(formatDurationZh(307_000)).toBe("5 分 7 秒");
    expect(formatDurationZh(60_000)).toBe("1 分");
    expect(collapseToolNames(["read", "bash", "read", "bash", "bash"])).toEqual([
      { name: "read", count: 2 },
      { name: "bash", count: 3 },
    ]);
    expect(
      formatSkillDiagnosticMessageZh(
        "collision",
        'Skill "exa-web-search-free" is shadowed by /w/SKILL.md. Edit the winning file or choose another name.',
      ),
    ).toContain("已被 /w/SKILL.md 覆盖");
    expect(eventActionLabelZh("enqueued")).toBe("已入队");
    expect(formatEventReasonZh("spawned task daily-1")).toBe("已创建任务 daily-1");
    expect(failureKindLabelZh("transient_upstream")).toBe("上游服务临时异常");
    expect(memorySourceLabelZh("migrated")).toBe("历史导入");
  });

  it("tracks split-pane state across tab unmount/remount and window resize", () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });

    function Harness({ mounted }: { mounted: boolean }) {
      const pane = useSplitPane(760);
      return (
        <div data-testid="state" data-split={String(pane.split)}>
          {mounted && <div ref={pane.paneRef} data-testid="pane" />}
        </div>
      );
    }

    const { rerender } = render(<Harness mounted={true} />);
    expect(screen.getByTestId("state")).toHaveAttribute("data-split", "true");

    // Unmount tab body, resize to mobile, remount tab body (simulates Radix TabsContent switch)
    rerender(<Harness mounted={false} />);
    act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      window.dispatchEvent(new Event("resize"));
    });
    rerender(<Harness mounted={true} />);
    expect(screen.getByTestId("state")).toHaveAttribute("data-split", "false");

    Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
  });
});
