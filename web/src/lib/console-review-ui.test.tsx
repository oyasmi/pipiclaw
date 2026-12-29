import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSideBySideRows, DiffPatchBody } from "@/components/diff/DiffPatchBody";
import { OptimizeScoreChart } from "@/components/optimize/OptimizeExperimentPanel";
import { api } from "@/lib/api-client";
import {
  closeInspectorDockTab,
  INITIAL_INSPECTOR_DOCK_STATE,
  MAX_INSPECTOR_DOCK_TABS,
  openInspectorDockTab,
} from "@/lib/inspector-dock";
import type { DiffFilePatch, OptimizeTrialRecord, RunDetailResponse } from "@/lib/review-types";
import { parseMarkdownFrontmatter } from "@/lib/utils";
import { RunDetailPanel } from "@/views/runs-jobs/RunDetailPanel";

afterEach(() => {
  cleanup();
});

describe("Web Console review UI primitives: OptimizeScoreChart, DiffPatchBody & InspectorDock", () => {
  it("renders OptimizeScoreChart for min and max directions and invokes onInspectRoundDiff on kept node click", () => {
    const trials: OptimizeTrialRecord[] = [
      {
        kind: "trial",
        round: 0,
        ts: "2026-12-25T10:00:00Z",
        hypothesis: "baseline",
        changeSummary: "initial",
        outcome: "kept",
        score: 100,
        sha: "aaaaaaa1111111",
        durationMs: 1200,
      },
      {
        kind: "trial",
        round: 1,
        ts: "2026-12-25T10:02:00Z",
        hypothesis: "reduce allocation",
        changeSummary: "pool buffers",
        outcome: "kept",
        score: 72,
        deltaFromIncumbent: -28,
        sha: "bbbbbbb2222222",
        durationMs: 1500,
      },
      {
        kind: "trial",
        round: 2,
        ts: "2026-12-25T10:04:00Z",
        hypothesis: "too aggressive",
        changeSummary: "bad heuristic",
        outcome: "reverted",
        score: 95,
        durationMs: 1100,
        pivotTriggered: true,
      },
      {
        kind: "trial",
        round: 3,
        ts: "2026-12-25T10:05:00Z",
        hypothesis: "syntax error",
        changeSummary: "broken build",
        outcome: "eval_error",
        error: "exit 1",
        durationMs: 500,
      },
    ];

    const onInspect = vi.fn();
    const { rerender } = render(
      <OptimizeScoreChart direction="min" targetScore={60} trials={trials} onInspectRoundDiff={onInspect} />,
    );
    expect(screen.getByText(/越小越好/)).toBeInTheDocument();
    expect(screen.getByText(/目标 60/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("optimize-point-r1"));
    expect(onInspect).toHaveBeenCalledWith("bbbbbbb2222222", 1);

    // Clicking reverted/eval_error nodes does not invoke diff inspection
    onInspect.mockClear();
    fireEvent.click(screen.getByTestId("optimize-point-r2"));
    fireEvent.click(screen.getByTestId("optimize-point-r3"));
    expect(onInspect).not.toHaveBeenCalled();

    // Max direction flips label cleanly
    rerender(<OptimizeScoreChart direction="max" targetScore={120} trials={trials} onInspectRoundDiff={onInspect} />);
    expect(screen.getByText(/越大越好/)).toBeInTheDocument();

    // 1-based rounds (e.g. [1, 2, 3, 4]) stay strictly inside the SVG plot bounds [52, 612]
    const oneBasedTrials = trials.map((t, idx) => ({ ...t, round: idx + 1 }));
    rerender(<OptimizeScoreChart direction="max" trials={oneBasedTrials} onInspectRoundDiff={onInspect} />);
    const lastNode = screen.getByTestId("optimize-point-r4");
    const hitCircle = lastNode.querySelector("circle");
    expect(Number(hitCircle?.getAttribute("cx"))).toBeLessThanOrEqual(612);
    expect(Number(hitCircle?.getAttribute("cx"))).toBeGreaterThanOrEqual(52);

    // Non-negative scores in [0, 1] clamp Y-axis ticks cleanly at >= 0 with rounded values
    const unitTrials: OptimizeTrialRecord[] = [
      {
        kind: "trial",
        round: 0,
        ts: "2026-12-25T10:00:00Z",
        hypothesis: "base",
        changeSummary: "",
        outcome: "reverted",
        score: 0,
        durationMs: 300,
      },
      {
        kind: "trial",
        round: 1,
        ts: "2026-12-25T10:01:00Z",
        hypothesis: "first",
        changeSummary: "",
        outcome: "kept",
        score: 1,
        sha: "ccccccc1111111",
        durationMs: 500,
      },
    ];
    rerender(<OptimizeScoreChart direction="max" trials={unitTrials} onInspectRoundDiff={onInspect} />);
    const tickLabels = Array.from(document.querySelectorAll("svg text"))
      .map((el) => el.textContent?.trim() ?? "")
      .filter((t) => /^-?\d+(?:\.\d+)?$/.test(t))
      .map(Number);
    expect(tickLabels.length).toBeGreaterThanOrEqual(3);
    expect(Math.min(...tickLabels)).toBeGreaterThanOrEqual(0);
    expect(tickLabels).toContain(0);
    expect(tickLabels).toContain(1);
  });

  it("strips leading YAML frontmatter cleanly before rendering Markdown body", () => {
    const parsed = parseMarkdownFrontmatter("---\nname: demo-skill\ndescription: A sample skill\n---\n# Heading\nBody");
    expect(parsed.fields).toEqual([
      { key: "name", value: "demo-skill" },
      { key: "description", value: "A sample skill" },
    ]);
    expect(parsed.body).toBe("# Heading\nBody");
  });

  it("renders DiffPatchBody in Unified, Side-by-Side, binary, and >5,000-line truncated guard modes", () => {
    const patch: DiffFilePatch = {
      path: "src/app.ts",
      status: "M",
      additions: 1,
      deletions: 1,
      binary: false,
      truncated: false,
      lineCount: 4,
      byteLength: 120,
      hunks: [
        {
          header: "@@ -1,3 +1,3 @@",
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 3,
          lines: [
            { type: "context", oldLine: 1, newLine: 1, content: "export const a = 1;" },
            { type: "del", oldLine: 2, content: "export const b = 2;" },
            { type: "add", newLine: 2, content: "export const b = 42;" },
          ],
        },
      ],
    };

    const rows = buildSideBySideRows(patch.hunks[0]!);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.left?.content).toBe("export const b = 2;");
    expect(rows[1]?.right?.content).toBe("export const b = 42;");

    const { rerender } = render(
      <DiffPatchBody patch={patch} viewMode="unified" wrapLines={false} hostDiffCmd="git diff base..head" />,
    );
    expect(screen.getByText(/export const b = 42;/)).toBeInTheDocument();

    rerender(<DiffPatchBody patch={patch} viewMode="split" wrapLines={true} hostDiffCmd="git diff base..head" />);
    expect(screen.getByText("export const b = 2;")).toBeInTheDocument();
    expect(screen.getByText("export const b = 42;")).toBeInTheDocument();

    // Truncated guard (>5000 lines)
    rerender(
      <DiffPatchBody
        patch={{ ...patch, truncated: true, truncatedReason: "Diff has 5200 changed lines", hunks: [] }}
        viewMode="unified"
        wrapLines={false}
        hostDiffCmd="git diff base..head"
      />,
    );
    expect(screen.getByText(/浏览器保护截断/)).toBeInTheDocument();
    expect(screen.getByText(/5200/)).toBeInTheDocument();

    // Binary guard
    rerender(
      <DiffPatchBody
        patch={{ ...patch, binary: true, hunks: [] }}
        viewMode="unified"
        wrapLines={false}
        hostDiffCmd="git diff base..head"
      />,
    );
    expect(screen.getByText(/二进制文件/)).toBeInTheDocument();
  });

  it("manages Right Inspector multi-tab dock up to 8 tabs while protecting pinned tabs", () => {
    let state = INITIAL_INSPECTOR_DOCK_STATE;
    for (let i = 1; i <= 10; i++) {
      state = openInspectorDockTab(state, {
        id: `log:run:default:run_${i}`,
        kind: "log",
        title: `run_${i}`,
        desk: "default",
        targetKind: "run",
        targetId: `run_${i}`,
      });
    }
    expect(state.tabs.length).toBe(MAX_INSPECTOR_DOCK_TABS);
    // Pinned context & background tabs are never evicted
    expect(state.tabs.some((t) => t.id === "context")).toBe(true);
    expect(state.tabs.some((t) => t.id === "background")).toBe(true);
    expect(state.activeTabId).toBe("log:run:default:run_10");

    // Closing active tab selects neighbor; closing pinned tab is a no-op
    state = closeInspectorDockTab(state, "log:run:default:run_10");
    expect(state.tabs.length).toBe(MAX_INSPECTOR_DOCK_TABS - 1);
    expect(state.activeTabId).toBe("log:run:default:run_9");

    const afterPinnedClose = closeInspectorDockTab(state, "context");
    expect(afterPinnedClose.tabs.some((t) => t.id === "context")).toBe(true);
  });

  it("renders RunDetailPanel with prompt, collapsible system prompt, output, tokens, live progress, and task navigation", async () => {
    const completedDetail: RunDetailResponse = {
      desk: "default",
      run: {
        runId: "run_fxsp4w",
        channelId: "webapi:conv_1",
        runtime: "external",
        harness: "antigravity-cli",
        agent: "agy-high",
        label: "请对开源方案做只读安全审查",
        source: "predefined",
        model: "gemini-4-carbon",
        purpose: "work",
        taskId: "task_9",
        status: "completed",
        startedAt: 1_700_000_000_000,
        finishedAt: 1_700_000_060_000,
        durationMs: 60_000,
        stalled: false,
        canSteer: false,
        turns: 1,
        toolCalls: 12,
        totalTokens: 24500,
        costKnown: false,
        usageKnown: true,
        executionSummary: "1 turns, 12 tool calls | commands: pytest (ok)",
      },
      tools: [],
      workingDirectory: "/repo",
      artifactDir: "/desk/subagent-artifacts/run_fxsp4w",
      usage: { input: 20000, output: 4500, cacheRead: 10000, cacheWrite: 0, total: 24500 },
      prompt: {
        text: "请完整审查仓库源码并给出风险清单。",
        truncated: false,
        totalBytes: 54,
        rawUrl: "/v1/console/desks/default/raw/desk/subagent-artifacts/run_fxsp4w/prompt.txt",
      },
      systemPrompt: {
        text: "只读审查，不要改动任何文件。",
        truncated: false,
        totalBytes: 42,
      },
      output: {
        text: "审查结论：未发现高危漏洞。",
        truncated: false,
        totalBytes: 39,
        rawUrl: "/v1/console/desks/default/raw/desk/subagent-artifacts/run_fxsp4w/output.md",
      },
      artifacts: [
        { name: "prompt.txt", bytes: 54 },
        { name: "output.md", bytes: 39 },
      ],
    };

    const runningDetail: RunDetailResponse = {
      ...completedDetail,
      run: {
        ...completedDetail.run,
        runId: "run_live01",
        status: "running",
        finishedAt: undefined,
      },
      output: undefined,
      lastOutputAt: Date.now() - 5000,
      recentActivity: ["bash: ls -la", "read: src/index.ts"],
    };

    const getDetailSpy = vi
      .spyOn(api, "getRunDetail")
      .mockResolvedValueOnce(completedDetail)
      .mockResolvedValueOnce(runningDetail);
    const onNavigateTask = vi.fn();

    try {
      const { rerender } = render(
        <RunDetailPanel
          desk="default"
          runId="run_fxsp4w"
          refreshToken={0}
          onSelectRun={vi.fn()}
          onNavigateTask={onNavigateTask}
          onInspectRunLog={vi.fn()}
          onContinueInChat={vi.fn()}
          onMutated={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText("请完整审查仓库源码并给出风险清单。")).toBeInTheDocument();
      });
      expect(screen.getByText("审查结论：未发现高危漏洞。")).toBeInTheDocument();
      expect(screen.getByText(/Token：25k/)).toBeInTheDocument();

      // System prompt is collapsed by default and expands on click
      expect(screen.queryByText("只读审查，不要改动任何文件。")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /角色指令/ }));
      expect(screen.getByText("只读审查，不要改动任何文件。")).toBeInTheDocument();

      // Clicking linked task navigates to Tasks view
      fireEvent.click(screen.getByRole("button", { name: /任务 task_9/ }));
      expect(onNavigateTask).toHaveBeenCalledWith("task_9");

      // Running run without output.md shows live activity progress instead of blank output
      rerender(
        <RunDetailPanel
          desk="default"
          runId="run_live01"
          refreshToken={1}
          onSelectRun={vi.fn()}
          onNavigateTask={onNavigateTask}
          onInspectRunLog={vi.fn()}
          onContinueInChat={vi.fn()}
          onMutated={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("run-live-progress")).toBeInTheDocument();
      });
      expect(screen.getByText("read: src/index.ts")).toBeInTheDocument();
    } finally {
      getDetailSpy.mockRestore();
    }
  });
});
