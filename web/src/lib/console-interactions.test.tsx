import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MarkdownView } from "@/components/chat/MarkdownView";
import { MessageTimeline } from "@/components/chat/MessageTimeline";
import { RightInspector } from "@/components/inspector/RightInspector";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatStreamStore, useConversationStream, useConversationStreaming } from "@/lib/chat-stream-store";
import {
  closeAllClosableInspectorDockTabs,
  closeOtherInspectorDockTabs,
  INITIAL_INSPECTOR_DOCK_STATE,
  openInspectorDockTab,
} from "@/lib/inspector-dock";
import { formatConsoleRoute, formatConsoleTitle, parseConsoleRoute } from "@/lib/route";
import {
  type ChatStreamState,
  mergeFetchedConversationItems,
  reduceStreamEvent,
  routeWsEvent,
} from "@/lib/stream-reducer";

describe("Web Console message actions, inspector dock, routing, and stream merge", () => {
  it("renders user (time, copy, rewind) and assistant (copy, fork, time) message action bars without thumbs buttons", async () => {
    const onFork = vi.fn().mockResolvedValue(undefined);
    const onRewind = vi.fn().mockResolvedValue(undefined);
    const nowSec = Math.floor(Date.now() / 1000) - 120;
    const { container, rerender } = render(
      <TooltipProvider>
        <MessageTimeline
          desk="default"
          loading={false}
          streaming={false}
          busy={false}
          onPreviewDocument={() => undefined}
          onFork={onFork}
          onRewind={onRewind}
          items={[
            {
              id: "u_1",
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "第一轮提问" }],
              pipiclaw_response_id: "resp_1",
              pipiclaw_created_at: nowSec,
            },
            {
              id: "call_1",
              type: "mcp_call",
              name: "edit",
              arguments: '{"path":"a.ts"}',
              pipiclaw_response_id: "resp_1",
              pipiclaw_created_at: nowSec + 5,
            },
            {
              id: "a_1",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text: "**第一轮回复**" }],
              pipiclaw_response_id: "resp_1",
              pipiclaw_created_at: nowSec + 10,
              pipiclaw_can_fork: true,
            },
          ]}
        />
      </TooltipProvider>,
    );

    expect(screen.getByRole("button", { name: "复制消息" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "回退到此对话点" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "从此处创建分支对话" })).toBeTruthy();
    expect(container.textContent).toContain("分钟前");
    expect(screen.queryByRole("button", { name: /赞|踩/ })).toBeNull();

    // Clicking fork triggers callback with response id
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "从此处创建分支对话" }));
    });
    expect(onFork).toHaveBeenCalledWith("resp_1");

    // Clicking rewind opens confirmation dialog with tool-call side-effect warning
    fireEvent.click(screen.getByRole("button", { name: "回退到此对话点" }));
    expect(screen.getByText("回退到此对话点？")).toBeTruthy();
    expect(screen.getByText(/包含 1 次工具调用/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认回退" }));
    });
    expect(onRewind).toHaveBeenCalledWith("resp_1");

    // While busy, fork and rewind buttons are hidden
    rerender(
      <TooltipProvider>
        <MessageTimeline
          desk="default"
          loading={false}
          streaming={false}
          busy={true}
          onPreviewDocument={() => undefined}
          onFork={onFork}
          onRewind={onRewind}
          items={[
            {
              id: "u_1",
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "第一轮提问" }],
              pipiclaw_response_id: "resp_1",
              pipiclaw_created_at: nowSec,
            },
            {
              id: "a_1",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text: "**第一轮回复**" }],
              pipiclaw_response_id: "resp_1",
              pipiclaw_created_at: nowSec + 10,
              pipiclaw_can_fork: true,
            },
          ]}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByRole("button", { name: "回退到此对话点" })).toBeNull();
    expect(screen.queryByRole("button", { name: "从此处创建分支对话" })).toBeNull();
  });

  it("manages inspector dock closable tabs and renders friendly 404 guidance without MEMORY.md shortcut", async () => {
    let dock = openInspectorDockTab(INITIAL_INSPECTOR_DOCK_STATE, {
      id: "doc:cwd:SOUL.md",
      kind: "document",
      title: "SOUL.md",
      doc: {
        desk: "default",
        scope: "cwd",
        path: "SOUL.md",
        title: "SOUL.md",
        rawUrl: "/v1/console/desks/default/raw/cwd/SOUL.md",
      },
    });
    dock = openInspectorDockTab(dock, {
      id: "doc:cwd:README.md",
      kind: "document",
      title: "README.md",
      doc: {
        desk: "default",
        scope: "cwd",
        path: "README.md",
        title: "README.md",
        rawUrl: "/v1/console/desks/default/raw/cwd/README.md",
      },
    });
    const keptOnlyActive = closeOtherInspectorDockTabs(dock);
    expect(keptOnlyActive.tabs.map((t) => t.id)).toEqual([
      "context",
      "files",
      "changes",
      "background",
      "doc:cwd:README.md",
    ]);
    const cleared = closeAllClosableInspectorDockTabs(dock);
    expect(cleared.tabs.map((t) => t.id)).toEqual(["context", "files", "changes", "background"]);
    expect(cleared.activeTabId).toBe("context");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "File not found." } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const singleMissingDock = {
        tabs: dock.tabs.slice(0, 5),
        activeTabId: "doc:cwd:SOUL.md",
      };
      render(
        <TooltipProvider>
          <RightInspector
            dock={singleMissingDock}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onCloseOtherTabs={() => undefined}
            onCloseAllClosableTabs={() => undefined}
            fullscreen={false}
            onToggleFullscreen={() => undefined}
            onClose={() => undefined}
            desk="default"
            conversationId={null}
            runtime={null}
            onSelectPreviewDoc={() => undefined}
          />
        </TooltipProvider>,
      );
      expect(screen.getByRole("button", { name: "管理已打开页签" })).toBeTruthy();
      expect(await screen.findByText(/未在工作目录中找到「SOUL\.md」/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "修改路径重试" })).toBeTruthy();
      expect(screen.queryByText(/直开 MEMORY\.md/)).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("parses, formats, and titles deep console routes including conversation, task, run, and desk query", () => {
    expect(parseConsoleRoute("/")).toEqual({
      view: "chat",
      conversationId: null,
      taskId: null,
      runId: null,
      desk: null,
    });
    expect(parseConsoleRoute("/c/conv_123", "?desk=work")).toEqual({
      view: "chat",
      conversationId: "conv_123",
      taskId: null,
      runId: null,
      desk: "work",
    });
    expect(parseConsoleRoute("/tasks/task_42/", "?desk=default")).toEqual({
      view: "tasks",
      conversationId: null,
      taskId: "task_42",
      runId: null,
      desk: "default",
    });
    expect(parseConsoleRoute("/runs/run_abc123/", "?desk=default")).toEqual({
      view: "runs",
      conversationId: null,
      taskId: null,
      runId: "run_abc123",
      desk: "default",
    });
    expect(parseConsoleRoute("/c/..", "?desk=bad/desk")).toEqual({
      view: "chat",
      conversationId: null,
      taskId: null,
      runId: null,
      desk: null,
    });
    expect(parseConsoleRoute("/unknown/path")).toEqual({
      view: "chat",
      conversationId: null,
      taskId: null,
      runId: null,
      desk: null,
    });

    expect(
      formatConsoleRoute({ view: "chat", conversationId: "conv_123", taskId: null, runId: null, desk: null }),
    ).toBe("/c/conv_123");
    expect(
      formatConsoleRoute({ view: "tasks", conversationId: null, taskId: "task_42", runId: null, desk: "work" }),
    ).toBe("/tasks/task_42?desk=work");
    expect(
      formatConsoleRoute({ view: "runs", conversationId: null, taskId: null, runId: "run_abc123", desk: "work" }),
    ).toBe("/runs/run_abc123?desk=work");
    expect(
      formatConsoleRoute({ view: "memory", conversationId: null, taskId: null, runId: null, desk: "default" }),
    ).toBe("/memory?desk=default");
    expect(formatConsoleTitle("chat", "上海小升初调研")).toBe("上海小升初调研 · Pipiclaw");
    expect(formatConsoleTitle("tasks", "ignored")).toBe("任务 · Pipiclaw");
  });

  it("keeps activeResponseId on in-progress turn when follow-up queues and preserves live deltas on fetch merge", () => {
    let state: ChatStreamState = { items: [], activeResponseId: null, streaming: false };
    state = reduceStreamEvent(state, {
      type: "response.in_progress",
      response: { id: "resp_running", status: "in_progress" },
    });
    expect(state.activeResponseId).toBe("resp_running");

    // Queued follow-up must not steal activeResponseId from the currently running response
    state = reduceStreamEvent(state, {
      type: "response.created",
      response: { id: "resp_queued", status: "queued" },
    });
    state = reduceStreamEvent(state, {
      type: "response.queued",
      response: { id: "resp_queued", status: "queued" },
    });
    expect(state.activeResponseId).toBe("resp_running");

    // Once the follow-up transitions to in_progress, it becomes active
    state = reduceStreamEvent(state, {
      type: "response.in_progress",
      response: { id: "resp_queued", status: "in_progress" },
    });
    expect(state.activeResponseId).toBe("resp_queued");

    // Fetch merge preserves longer in-progress streaming content and trailing WS-only live items
    const merged = mergeFetchedConversationItems(
      [
        {
          id: "u_1",
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "你好" }],
        },
        {
          id: "msg_live",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [{ type: "output_text", text: "实时已经输出了很长一段文字" }],
        },
        {
          id: "mcp_live",
          type: "mcp_call",
          name: "read",
          status: "in_progress",
          arguments: '{"path":"a.ts"}',
        },
      ],
      [
        {
          id: "u_1",
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "你好" }],
        },
        {
          id: "msg_live",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [{ type: "output_text", text: "" }],
        },
      ],
      { streaming: true, preserveOlder: false },
    );
    expect(merged.find((i) => i.id === "msg_live")?.content?.[0]?.text).toBe("实时已经输出了很长一段文字");
    expect(merged.some((i) => i.id === "mcp_live")).toBe(true);

    // Subscribed background turn deltas tagged with `stream_id: convId` stream incrementally before completion
    let routed = { streamsByConv: new Map<string, ChatStreamState>(), respToConv: new Map<string, string>() };
    for (const ev of [
      { type: "response.in_progress", stream_id: "conv_bg", response: { id: "resp_bg", status: "in_progress" } },
      {
        type: "response.output_item.added",
        stream_id: "conv_bg",
        item: { id: "msg_bg", type: "message", role: "assistant", status: "in_progress", content: [] },
      },
      { type: "response.output_text.delta", stream_id: "conv_bg", item_id: "msg_bg", delta: "逐字" },
      { type: "response.output_text.delta", stream_id: "conv_bg", item_id: "msg_bg", delta: "流式输出" },
    ]) {
      routed = routeWsEvent(routed, "conv_bg", ev).nextState;
    }
    const bgStream = routed.streamsByConv.get("conv_bg");
    expect(bgStream?.streaming).toBe(true);
    expect(bgStream?.items.find((i) => i.id === "msg_bg")?.content?.[0]?.text).toBe("逐字流式输出");

    // Monotonic merge never regresses a completed item back to an older in_progress empty snapshot.
    const monotonic = mergeFetchedConversationItems(
      [
        {
          id: "rs_done",
          type: "reasoning",
          status: "completed",
          summary: [{ type: "summary_text", text: "思考完成" }],
        },
        {
          id: "msg_live_2",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [{ type: "output_text", text: "已经输出的内容" }],
        },
      ],
      [
        { id: "rs_done", type: "reasoning", status: "in_progress", summary: [] },
        { id: "msg_live_2", type: "message", role: "assistant", status: "in_progress", content: [] },
      ],
      { streaming: false, preserveOlder: false },
    );
    expect(monotonic.find((i) => i.id === "rs_done")?.status).toBe("completed");
    expect(monotonic.find((i) => i.id === "rs_done")?.summary?.[0]?.text).toBe("思考完成");
    expect(monotonic.find((i) => i.id === "msg_live_2")?.content?.[0]?.text).toBe("已经输出的内容");
  });

  it("isolates ChatStreamStore subscriptions per conversation and avoids spurious streaming re-renders on deltas", () => {
    const store = new ChatStreamStore();
    const conv1Listener = vi.fn();
    const conv2Listener = vi.fn();
    const unsub1 = store.subscribeConversation("conv_1", conv1Listener);
    const unsub2 = store.subscribeConversation("conv_2", conv2Listener);

    let streamingRenders = 0;
    let streamRenders = 0;

    function StreamingProbe() {
      streamingRenders += 1;
      const streaming = useConversationStreaming(store, "conv_1");
      return <span data-testid="streaming-flag">{String(streaming)}</span>;
    }

    function StreamProbe() {
      streamRenders += 1;
      const stream = useConversationStream(store, "conv_1");
      const text = stream.items.find((i) => i.id === "msg_1")?.content?.[0]?.text ?? "";
      return <span data-testid="stream-text">{text}</span>;
    }

    render(
      <>
        <StreamingProbe />
        <StreamProbe />
      </>,
    );

    expect(screen.getByTestId("streaming-flag")).toHaveTextContent("false");
    expect(streamingRenders).toBe(1);
    expect(streamRenders).toBe(1);

    act(() => {
      store.applyWsEvent("conv_1", {
        type: "response.created",
        stream_id: "conv_1",
        response: { id: "resp_1", status: "in_progress" },
      });
    });
    expect(screen.getByTestId("streaming-flag")).toHaveTextContent("true");
    expect(streamingRenders).toBe(2);
    expect(conv1Listener).toHaveBeenCalledTimes(1);
    expect(conv2Listener).not.toHaveBeenCalled();

    act(() => {
      store.applyWsEvent("conv_1", {
        type: "response.output_item.added",
        stream_id: "conv_1",
        item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
      });
      store.applyWsEvent("conv_1", {
        type: "response.output_text.delta",
        stream_id: "conv_1",
        item_id: "msg_1",
        delta: "a",
      });
      store.applyWsEvent("conv_1", {
        type: "response.output_text.delta",
        stream_id: "conv_1",
        item_id: "msg_1",
        delta: "b",
      });
      store.applyWsEvent("conv_1", {
        type: "response.output_text.delta",
        stream_id: "conv_1",
        item_id: "msg_1",
        delta: "c",
      });
    });

    expect(screen.getByTestId("stream-text")).toHaveTextContent("abc");
    expect(screen.getByTestId("streaming-flag")).toHaveTextContent("true");
    expect(streamingRenders).toBe(2);
    expect(conv1Listener).toHaveBeenCalledTimes(5);
    expect(conv2Listener).not.toHaveBeenCalled();

    act(() => {
      store.applyWsEvent("conv_1", {
        type: "response.completed",
        stream_id: "conv_1",
        response: { id: "resp_1", output: [] },
      });
    });
    expect(screen.getByTestId("streaming-flag")).toHaveTextContent("false");
    expect(streamingRenders).toBe(3);
    expect(conv2Listener).not.toHaveBeenCalled();

    act(() => {
      store.removeConversation("conv_1");
    });
    expect(store.getConversationStream("conv_1").items).toHaveLength(0);

    unsub1();
    unsub2();
  });

  it("renders initial streaming Markdown immediately, coalesces rapid updates, and flushes synchronously on end", () => {
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(<MarkdownView content="" streaming={true} />);
      expect(container.textContent).toBe("");

      // First non-empty chunk renders immediately with 0ms latency
      rerender(<MarkdownView content="Hello" streaming={true} />);
      expect(container.textContent).toContain("Hello");

      // Rapid updates within the throttle window coalesce instead of re-parsing immediately
      rerender(<MarkdownView content="Hello 1" streaming={true} />);
      rerender(<MarkdownView content="Hello 12" streaming={true} />);
      rerender(<MarkdownView content="Hello 123" streaming={true} />);
      expect(container.textContent?.trim()).toBe("Hello");

      // Advancing past the frame interval flushes the latest coalesced text
      act(() => {
        vi.advanceTimersByTime(40);
      });
      expect(container.textContent?.trim()).toBe("Hello 123");

      // Further streaming delta is buffered, then turning streaming=false flushes synchronously
      rerender(<MarkdownView content="Hello 1234" streaming={true} />);
      expect(container.textContent?.trim()).toBe("Hello 123");

      rerender(<MarkdownView content="Hello **final**" streaming={false} />);
      expect(container.textContent?.trim()).toBe("Hello final");
      expect(container.querySelector("strong")?.textContent).toBe("final");
    } finally {
      vi.useRealTimers();
    }
  });
});
