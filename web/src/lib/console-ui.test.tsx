import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { Composer } from "@/components/chat/Composer";
import { MessageTimeline } from "@/components/chat/MessageTimeline";
import { DiffPatchBody } from "@/components/diff/DiffPatchBody";
import { RightInspector } from "@/components/inspector/RightInspector";
import { ThreeColumnFrame } from "@/components/layout/ThreeColumnFrame";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  closeAllClosableInspectorDockTabs,
  closeOtherInspectorDockTabs,
  INITIAL_INSPECTOR_DOCK_STATE,
  openInspectorDockTab,
} from "@/lib/inspector-dock";
import {
  collapseToolNames,
  formatCronScheduleZh,
  formatDurationZh,
  formatSkillDiagnosticMessageZh,
} from "@/lib/labels";
import { renderSafeMarkdown } from "@/lib/markdown";
import { formatConsoleRoute, formatConsoleTitle, parseConsoleRoute } from "@/lib/route";
import { type ChatStreamState, reduceStreamEvent, routeWsEvent } from "@/lib/stream-reducer";
import { useSplitPane } from "@/lib/use-split-pane";
import { cn, formatRelativeTimeZh } from "@/lib/utils";
import { changed } from "@/views/settings/fields";
import { Pairs, pairPatch, pairs } from "@/views/settings/PairFields";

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
      item: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        phase: "final_answer",
        status: "in_progress",
        content: [],
      },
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

    // Busy mode keeps textbox enabled and surfaces Stop + Steer send only when input is present
    rerender(
      <TooltipProvider>
        <Composer conversationId="conv_1" busy={true} commands={commands} onSend={onSend} onStop={onStop} />
      </TooltipProvider>,
    );
    expect(screen.getByRole("textbox")).toBe(textarea);
    expect(textarea).toHaveValue("/ta");
    expect(textarea).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /停止/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "插话引导发送" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "切换忙时发送模式" })).toBeInTheDocument();

    // Clearing input hides the steer send/mode controls, leaving only the restrained Stop icon button
    fireEvent.change(textarea, { target: { value: "" } });
    expect(screen.getByRole("button", { name: /停止/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "插话引导发送" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换忙时发送模式" })).toBeNull();
  });

  it("merges consecutive reasoning and tool items into one activity group and renders Markdown in reasoning", () => {
    render(
      <MessageTimeline
        desk="default"
        loading={false}
        streaming={false}
        onPreviewDocument={vi.fn()}
        items={[
          {
            type: "reasoning",
            id: "r1",
            status: "completed",
            summary: [{ type: "summary_text", text: "**First thought**" }],
          },
          { type: "mcp_call", id: "t1", status: "completed", name: "read", output: "out1" },
          {
            type: "reasoning",
            id: "r2",
            status: "completed",
            summary: [{ type: "summary_text", text: "Second thought" }],
          },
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

  it("transitions cleanly from loading to authenticated without hook-order errors", async () => {
    const origFetch = globalThis.fetch;
    const origWs = globalThis.WebSocket;
    const origEs = globalThis.EventSource;
    const origMatchMedia = window.matchMedia;

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      send() {}
      close() {}
    }
    class MockEventSource {
      addEventListener() {}
      close() {}
      onerror: (() => void) | null = null;
    }

    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/session")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            principal: { name: "local", desks: null, local: true },
            version: "0.9.8-beta.4",
            capabilities: { dingtalkEnabled: false, webEnabled: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/desks")) {
        return new Response(JSON.stringify({ desks: [] }), { status: 200 });
      }
      if (url.includes("/conversations")) {
        return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
      }
      if (url.includes("/models")) {
        return new Response(
          JSON.stringify({
            defaultModel: null,
            defaultThinking: "medium",
            availableThinkingLevels: ["off", "low", "medium", "high"],
            models: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/commands")) {
        return new Response(JSON.stringify({ builtIn: [], session: [] }), { status: 200 });
      }
      if (url.includes("/mcp")) {
        return new Response(JSON.stringify({ servers: [], refreshedAt: new Date().toISOString() }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    try {
      const { unmount } = render(
        <TooltipProvider>
          <App />
        </TooltipProvider>,
      );
      expect(await screen.findByText("全部工位")).toBeVisible();
      unmount();
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWs;
      globalThis.EventSource = origEs;
      window.matchMedia = origMatchMedia;
    }
  });

  it("isolates split diff columns with independent horizontal scroll when unwrap and fixed overflow-hidden when wrapped", () => {
    const patch = {
      path: "src/example.ts",
      status: "M" as const,
      binary: false,
      truncated: false,
      additions: 1,
      deletions: 1,
      byteLength: 120,
      lineCount: 2,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: [
            { type: "del" as const, oldLine: 1, content: "const veryLongLeftLine = 'alpha-beta-gamma-delta';" },
            { type: "add" as const, newLine: 1, content: "const veryLongRightLine = 'epsilon-zeta-eta-theta';" },
          ],
        },
      ],
    };

    const { container, rerender } = render(
      <DiffPatchBody patch={patch} viewMode="split" wrapLines={false} hostDiffCmd="git diff" />,
    );
    const scrollers = container.querySelectorAll(".grid-cols-2 > div.overflow-x-auto");
    expect(scrollers).toHaveLength(2);
    expect(container.querySelectorAll("table")).toHaveLength(2);

    rerender(<DiffPatchBody patch={patch} viewMode="split" wrapLines={true} hostDiffCmd="git diff" />);
    const table = container.querySelector("table");
    expect(table).toHaveClass("table-fixed");
    const wrappedCells = container.querySelectorAll("td.overflow-hidden");
    expect(wrappedCells.length).toBeGreaterThanOrEqual(2);
  });

  it("clears stale context and re-attributes usage when switching to an empty desk in RightInspector", async () => {
    const origFetch = globalThis.fetch;
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = () => {};

    const requestedUsageDesks: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/context")) {
        return new Response(
          JSON.stringify({
            channelId: "webapi:conv_1",
            desk: "default",
            totalUnits: 3955,
            estimatedTokens: 5000,
            toolCount: 30,
            toolSchemaUnits: 2653,
            toolSchemaTargetUnits: 3000,
            sections: [],
            tools: [],
            sessionUsage: { cacheHitRate: 0.56 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/usage")) {
        const parsedUrl = new URL(url, "http://127.0.0.1");
        const deskParam = parsedUrl.searchParams.get("desk") ?? "default";
        requestedUsageDesks.push(deskParam);
        const totalCost = deskParam === "default" ? 1.6644 : 0;
        const totalTokens = deskParam === "default" ? 104_000_000 : 0;
        return new Response(
          JSON.stringify({
            mode: "default",
            desk: deskParam,
            windows: [
              {
                title: "本月 (2026-12)",
                since: "2026-12-01T00:00:00.000Z",
                until: "2026-12-26T00:00:00.000Z",
                desk: {
                  totalCost,
                  totalTokens,
                  entryCount: deskParam === "default" ? 10 : 0,
                  byKind: {},
                  byModel: {},
                  byChannel: {},
                  byTask: {},
                  unknownUsageCount: 0,
                  unknownCostCount: 0,
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const dock = {
      activeTabId: "context",
      tabs: [{ id: "context" as const, kind: "context" as const, title: "上下文" }],
    };

    try {
      const { rerender } = render(
        <RightInspector
          dock={dock}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          fullscreen={false}
          onToggleFullscreen={vi.fn()}
          onClose={vi.fn()}
          desk="default"
          conversationId="conv_1"
          runtime={null}
          onSelectPreviewDoc={vi.fn()}
        />,
      );
      expect(await screen.findByText(/3,955 u/)).toBeVisible();
      expect(await screen.findByText(/\$1\.6644/)).toBeVisible();

      rerender(
        <RightInspector
          dock={dock}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          fullscreen={false}
          onToggleFullscreen={vi.fn()}
          onClose={vi.fn()}
          desk="investment"
          conversationId={null}
          runtime={null}
          onSelectPreviewDoc={vi.fn()}
        />,
      );

      expect(await screen.findByText(/当前工位「investment」暂无活跃对话/)).toBeVisible();
      expect(screen.queryByText(/3,955 u/)).toBeNull();
      expect(await screen.findByText("工位（investment）")).toBeVisible();
      expect(screen.queryByText(/\$1\.6644/)).toBeNull();
      expect(await screen.findByText(/\$0\.0000/)).toBeVisible();
      expect(requestedUsageDesks).toContain("investment");
    } finally {
      globalThis.fetch = origFetch;
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("humanizes common cron schedules and renders CJK bold markdown safely", () => {
    expect(formatCronScheduleZh("10 1 * * *")).toBe("每天 01:10");
    expect(formatCronScheduleZh("21 4 * * 1-6")).toBe("周一至周六 04:21");
    expect(formatCronScheduleZh("0 9 * * 1-5")).toBe("工作日 09:00");
    expect(formatCronScheduleZh("*/15 * * * *")).toBe("每 15 分钟");
    expect(formatCronScheduleZh("0 */6 * * *")).toBe("每 6 小时");
    expect(formatCronScheduleZh("0 9 1 * *")).toBe("0 9 1 * *");

    expect(renderSafeMarkdown("**默认推荐小米17 Ultra。**它价格明显低")).toContain(
      "<strong>默认推荐小米17 Ultra。</strong>它价格明显低",
    );
    expect(renderSafeMarkdown("示例 `**not bold。**字` 结束")).not.toContain("<strong>");
    expect(renderSafeMarkdown("```md\n**not bold。**字\n```")).not.toContain("<strong>");
    expect(cn("rounded-panel border", "rounded-none")).toBe("border rounded-none");
  });

  it("isolates multi-conversation WS events, reads flat errors, and prunes respToConv on completion", () => {
    let state = { streamsByConv: new Map<string, ChatStreamState>(), respToConv: new Map<string, string>() };

    // Start response in conv_a and conv_b
    let res = routeWsEvent(state, "conv_a", {
      type: "response.created",
      stream_id: "conv_a",
      response: { id: "resp_a", status: "in_progress" },
    });
    state = res.nextState;
    res = routeWsEvent(state, "conv_a", {
      type: "response.created",
      stream_id: "conv_b",
      response: { id: "resp_b", status: "in_progress" },
    });
    state = res.nextState;

    // Add item and delta in conv_b while viewing conv_a
    res = routeWsEvent(state, "conv_a", {
      type: "response.output_item.added",
      stream_id: "conv_b",
      item: { id: "msg_b", type: "message", role: "assistant", status: "in_progress", content: [] },
    });
    state = res.nextState;
    res = routeWsEvent(state, "conv_a", {
      type: "response.output_text.delta",
      stream_id: "conv_b",
      item_id: "msg_b",
      delta: "secret-b",
    });
    state = res.nextState;

    expect(state.streamsByConv.get("conv_a")?.items ?? []).toHaveLength(0);
    expect(state.streamsByConv.get("conv_b")?.items[0]?.content?.[0]?.text).toBe("secret-b");
    expect(state.respToConv.get("resp_b")).toBe("conv_b");

    // Flat error scoped to conv_b does not stop conv_a
    res = routeWsEvent(state, "conv_a", {
      type: "error",
      stream_id: "conv_b",
      message: "bad request",
    });
    state = res.nextState;
    expect(res.errorMessage).toBe("bad request");
    expect(state.streamsByConv.get("conv_a")?.streaming).toBe(true);
    expect(state.streamsByConv.get("conv_b")?.streaming).toBe(false);

    // Terminal event removes respToConv mapping
    res = routeWsEvent(state, "conv_a", {
      type: "response.completed",
      response: { id: "resp_a", output: [] },
    });
    state = res.nextState;
    expect(res.isTerminal).toBe(true);
    expect(res.eventConvId).toBe("conv_a");
    expect(state.respToConv.has("resp_a")).toBe(false);
    expect(state.streamsByConv.get("conv_a")?.streaming).toBe(false);
  });

  it("hardens markdown links and images via DOMPurify hooks", () => {
    const html = renderSafeMarkdown(
      [
        "[proto](//evil.example/phish)",
        '<a href="https://example.com" target="_blank">ext</a>',
        "![remote](https://evil.example/track.png)",
        "![local](/v1/console/media/abc)",
        "![inline](data:image/png;base64,AAAA)",
      ].join("\n\n"),
    );
    expect(html).not.toContain("//evil.example/phish");
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("https://evil.example/track.png");
    expect(html).toContain('src="/v1/console/media/abc"');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
  });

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

  it("validates settings pairPatch/changed and preserves row identity on Pairs deletion", () => {
    expect(changed({ a: 1, b: "x" }, { a: 1, b: "y" })).toEqual({ b: "y" });
    const initial = pairs(["X-One", "X-Two"]);
    expect(pairPatch(["X-One", "X-Two"], initial)).toBeUndefined();
    expect(pairPatch(["X-One", "X-Two"], [initial[1]!])).toEqual({ "X-One": null });
    expect(() =>
      pairPatch(
        [],
        [
          { name: "DUP", value: "1" },
          { name: "DUP", value: "2" },
        ],
      ),
    ).toThrow("请填写不重复的名称");

    let rows = pairs(["A", "B"]);
    const setRows = vi.fn((next) => {
      rows = next;
    });
    const { rerender } = render(<Pairs title="请求头" rows={rows} set={setRows} />);
    const secondInput = screen.getByLabelText("请求头值2");
    fireEvent.change(secondInput, { target: { value: "secret-b" } });
    fireEvent.click(screen.getByLabelText("移除请求头1"));
    rerender(<Pairs title="请求头" rows={rows} set={setRows} />);
    expect(screen.getByLabelText("请求头名称1")).toHaveValue("B");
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
    expect(keptOnlyActive.tabs.map((t) => t.id)).toEqual(["context", "background", "doc:cwd:README.md"]);
    const cleared = closeAllClosableInspectorDockTabs(dock);
    expect(cleared.tabs.map((t) => t.id)).toEqual(["context", "background"]);
    expect(cleared.activeTabId).toBe("context");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "File not found." } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const singleMissingDock = {
        tabs: dock.tabs.slice(0, 3),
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

  it("parses, formats, and titles deep console routes including conversation, task, and desk query", () => {
    expect(parseConsoleRoute("/")).toEqual({ view: "chat", conversationId: null, taskId: null, desk: null });
    expect(parseConsoleRoute("/c/conv_123", "?desk=work")).toEqual({
      view: "chat",
      conversationId: "conv_123",
      taskId: null,
      desk: "work",
    });
    expect(parseConsoleRoute("/tasks/task_42/", "?desk=default")).toEqual({
      view: "tasks",
      conversationId: null,
      taskId: "task_42",
      desk: "default",
    });
    expect(parseConsoleRoute("/c/..", "?desk=bad/desk")).toEqual({
      view: "chat",
      conversationId: null,
      taskId: null,
      desk: null,
    });
    expect(parseConsoleRoute("/unknown/path")).toEqual({
      view: "chat",
      conversationId: null,
      taskId: null,
      desk: null,
    });

    expect(formatConsoleRoute({ view: "chat", conversationId: "conv_123", taskId: null, desk: null })).toBe(
      "/c/conv_123",
    );
    expect(formatConsoleRoute({ view: "tasks", conversationId: null, taskId: "task_42", desk: "work" })).toBe(
      "/tasks/task_42?desk=work",
    );
    expect(formatConsoleRoute({ view: "memory", conversationId: null, taskId: null, desk: "default" })).toBe(
      "/memory?desk=default",
    );
    expect(formatConsoleTitle("chat", "上海小升初调研")).toBe("上海小升初调研 · Pipiclaw");
    expect(formatConsoleTitle("tasks", "ignored")).toBe("任务 · Pipiclaw");
  });
});
