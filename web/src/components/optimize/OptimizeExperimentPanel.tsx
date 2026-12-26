import { ArrowDownRight, ArrowUpRight, GitCommitHorizontal, Target, TrendingUp } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatTrialDurationZh, trialOutcomeLabelZh } from "@/lib/labels";
import type { OptimizeLedgerRecord, OptimizeTrialRecord, TaskOptimizeSummary } from "@/lib/review-types";
import { cn } from "@/lib/utils";

interface OptimizeScoreChartProps {
  direction: "min" | "max";
  targetScore?: number;
  trials: OptimizeTrialRecord[];
  onInspectRoundDiff?: (sha: string, round: number) => void;
}

/**
 * Pure SVG interactive score chart for `optimize` tasks (zero external chart bundle).
 * Adapts to `min`/`max` direction, draws dashed target line & monotonic incumbent envelope,
 * highlights `kept`/`reverted`/`eval_error`/`pivotTriggered`, and links `kept` nodes to Git Diff.
 */
export function OptimizeScoreChart({
  direction,
  targetScore,
  trials,
  onInspectRoundDiff,
}: OptimizeScoreChartProps) {
  const [hovered, setHovered] = useState<OptimizeTrialRecord | null>(null);

  const width = 640;
  const height = 220;
  const padLeft = 52;
  const padRight = 28;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const { minY, maxY, yTicksValues, incumbentPoints } = useMemo(() => {
    const numericScores = trials
      .map((t) => t.score)
      .filter((s): s is number => typeof s === "number" && Number.isFinite(s));
    if (targetScore !== undefined && Number.isFinite(targetScore)) numericScores.push(targetScore);

    const allNonNegative = numericScores.every((s) => s >= 0);
    let rawLo = numericScores.length > 0 ? Math.min(...numericScores) : 0;
    let rawHi = numericScores.length > 0 ? Math.max(...numericScores) : 1;
    if (rawLo === rawHi) {
      const margin = Math.max(0.25, Math.abs(rawLo) * 0.25);
      rawLo -= margin;
      rawHi += margin;
    }
    if (allNonNegative && rawLo < 0) rawLo = 0;

    const roughSpan = Math.max(1e-6, rawHi - rawLo);
    const roughStep = roughSpan / 4;
    const mag = 10 ** Math.floor(Math.log10(roughStep));
    const norm = roughStep / mag;
    const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
    const step = niceNorm * mag;

    let lo = Math.floor(rawLo / step) * step;
    if (allNonNegative && lo < 0) lo = 0;
    let hi = Math.ceil(rawHi / step) * step;
    if (hi <= lo) hi = lo + step * 4;

    const ticks: number[] = [];
    for (let v = lo; v <= hi + step * 0.001; v += step) {
      ticks.push(Number(v.toFixed(6)));
      if (ticks.length > 8) break;
    }

    const envelope: Array<{ round: number; score: number }> = [];
    let best: number | undefined;
    for (const trial of trials) {
      if (trial.outcome === "kept" && typeof trial.score === "number") {
        best = trial.score;
      }
      if (best !== undefined) {
        envelope.push({ round: trial.round, score: best });
      }
    }
    return { minY: lo, maxY: hi, yTicksValues: ticks, incumbentPoints: envelope };
  }, [trials, targetScore]);

  const minRound = trials.length > 0 ? Math.min(...trials.map((t) => t.round)) : 0;
  const maxRound = trials.length > 0 ? Math.max(...trials.map((t) => t.round)) : 1;
  const roundSpan = maxRound - minRound;
  const plotPadX = 14;
  const xForRound = (round: number) =>
    trials.length <= 1 || roundSpan <= 0
      ? padLeft + plotW / 2
      : padLeft + plotPadX + ((round - minRound) / roundSpan) * Math.max(1, plotW - plotPadX * 2);
  const yForScore = (score: number) => {
    const ratio = (score - minY) / Math.max(1e-9, maxY - minY);
    return padTop + (1 - ratio) * plotH;
  };

  const yTicks = yTicksValues.map((val) => ({ val, y: yForScore(val) }));

  const envelopePath = useMemo(() => {
    if (incumbentPoints.length === 0) return "";
    return incumbentPoints
      .map((pt, idx) => {
        const x = xForRound(pt.round);
        const y = yForScore(pt.score);
        if (idx === 0) return `M ${x} ${y}`;
        const prevY = yForScore(incumbentPoints[idx - 1]!.score);
        return `L ${x} ${prevY} L ${x} ${y}`;
      })
      .join(" ");
  }, [incumbentPoints, minY, maxY, minRound, maxRound, trials.length]);

  if (trials.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border py-10 text-center text-xs text-muted-foreground">
        暂无试验记录，等待 Round 0 锁定基线分数。
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="relative rounded-xl border border-border bg-card p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <TrendingUp className="h-3.5 w-3.5" />
            <span>指标优化曲线（目标：{direction === "min" ? "越小越好 ↓" : "越大越好 ↑"}）</span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-emerald-500" /> 保留（点击看差异）
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full border border-muted-foreground bg-card" /> 已回滚
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="text-rose-500 font-mono">✕</span> 评测报错
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rotate-45 bg-amber-500" /> 换方向探索
            </span>
          </div>
        </div>

        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`指标优化实验曲线，优化方向 ${direction}`}
          className="h-[220px] w-full overflow-hidden"
        >
          {/* Horizontal gridlines + Y labels */}
          {yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={tick.y}
                y2={tick.y}
                stroke="currentColor"
                className="text-border"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={tick.y + 3.5}
                textAnchor="end"
                className="fill-muted-foreground text-xs font-mono"
              >
                {Number.isInteger(tick.val) ? tick.val : Number(tick.val.toFixed(2))}
              </text>
            </g>
          ))}

          {/* Target line */}
          {targetScore !== undefined && Number.isFinite(targetScore) && (
            <g>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={yForScore(targetScore)}
                y2={yForScore(targetScore)}
                stroke="currentColor"
                className="text-info"
                strokeDasharray="5 4"
                strokeWidth="1.25"
              />
              <text
                x={width - padRight}
                y={yForScore(targetScore) - 4}
                textAnchor="end"
                className="fill-blue-600 dark:fill-blue-400 text-xs font-mono"
              >
                目标 {targetScore}
              </text>
            </g>
          )}

          {/* Incumbent monotonic step envelope */}
          {envelopePath && (
            <path
              d={envelopePath}
              fill="none"
              stroke="currentColor"
              className="text-emerald-500/75"
              strokeWidth="2"
            />
          )}

          {/* X axis tick labels (kept separate from point hit targets) */}
          {trials.map((trial, idx) =>
            trials.length <= 12 || idx === 0 || idx === trials.length - 1 || idx % 2 === 0 ? (
              <text
                key={`x-${trial.round}`}
                x={xForRound(trial.round)}
                y={height - 8}
                textAnchor="middle"
                className="fill-muted-foreground text-xs font-mono"
              >
                R{trial.round}
              </text>
            ) : null,
          )}

          {/* Trial nodes */}
          {trials.map((trial) => {
            const cx = xForRound(trial.round);
            const fallbackY = padTop + plotH - 8;
            const cy =
              typeof trial.score === "number" && Number.isFinite(trial.score) ? yForScore(trial.score) : fallbackY;
            const clickable = trial.outcome === "kept" && Boolean(trial.sha && onInspectRoundDiff);
            return (
              <g
                key={trial.round}
                data-testid={`optimize-point-r${trial.round}`}
                data-outcome={trial.outcome}
                onMouseEnter={() => setHovered(trial)}
                onMouseLeave={() => setHovered((cur) => (cur?.round === trial.round ? null : cur))}
                onClick={() => {
                  if (clickable && trial.sha) onInspectRoundDiff?.(trial.sha, trial.round);
                }}
                className={cn(clickable && "cursor-pointer")}
              >
                <circle cx={cx} cy={cy} r={11} fill="transparent" />
                {trial.outcome === "eval_error" ? (
                  <g className="text-rose-500">
                    <line x1={cx - 4} y1={cy - 4} x2={cx + 4} y2={cy + 4} stroke="currentColor" strokeWidth="2" />
                    <line x1={cx + 4} y1={cy - 4} x2={cx - 4} y2={cy + 4} stroke="currentColor" strokeWidth="2" />
                  </g>
                ) : trial.pivotTriggered ? (
                  <polygon
                    points={`${cx},${cy - 6} ${cx + 6},${cy} ${cx},${cy + 6} ${cx - 6},${cy}`}
                    className="fill-amber-500 stroke-background"
                    strokeWidth="1.5"
                  />
                ) : trial.outcome === "kept" ? (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={hovered?.round === trial.round ? 6.5 : 5}
                    className="fill-emerald-500 stroke-background transition-all"
                    strokeWidth="1.5"
                  />
                ) : (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={hovered?.round === trial.round ? 5.5 : 4.2}
                    className="fill-card stroke-muted-foreground"
                    strokeWidth="1.5"
                  />
                )}
              </g>
            );
          })}
        </svg>

        {hovered && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-secondary/50 px-3 py-1.5 text-xs">
            <div className="min-w-0">
              <span className="font-mono font-medium text-foreground">R{hovered.round}</span>
              <span className="mx-1.5 text-muted-foreground">·</span>
              <span className="text-foreground">{hovered.hypothesis}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
              {hovered.score !== undefined && <span>分数 {hovered.score}</span>}
              {hovered.deltaFromIncumbent !== undefined && (
                <span className="text-muted-foreground">
                  Δ={hovered.deltaFromIncumbent >= 0 ? `+${hovered.deltaFromIncumbent}` : hovered.deltaFromIncumbent}
                </span>
              )}
              {hovered.outcome === "kept" && hovered.sha && (
                <span className="text-success">点击查看差异（{hovered.sha.slice(0, 7)}）</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

interface OptimizeExperimentPanelProps {
  summary: TaskOptimizeSummary;
  ledger: OptimizeLedgerRecord[];
  onInspectRoundDiff: (sha: string, round: number) => void;
}

export function OptimizeExperimentPanel({ summary, ledger, onInspectRoundDiff }: OptimizeExperimentPanelProps) {
  const trials = useMemo(
    () => ledger.filter((r): r is OptimizeTrialRecord => r.kind === "trial").sort((a, b) => a.round - b.round),
    [ledger],
  );

  const deltaPct = useMemo(() => {
    if (
      summary.baselineScore === undefined ||
      summary.incumbentScore === undefined ||
      summary.baselineScore === 0
    ) {
      return undefined;
    }
    return ((summary.incumbentScore - summary.baselineScore) / Math.abs(summary.baselineScore)) * 100;
  }, [summary.baselineScore, summary.incumbentScore]);

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">基线分</div>
          <div className="mt-1 font-mono text-base font-medium tabular-nums">
            {summary.baselineScore ?? "—"}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>当前最优</span>
            {summary.direction === "min" ? (
              <ArrowDownRight className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <ArrowUpRight className="h-3.5 w-3.5 text-emerald-500" />
            )}
          </div>
          <div className="mt-1 flex items-baseline gap-1.5 font-mono text-base font-medium tabular-nums">
            <span>{summary.incumbentScore ?? "—"}</span>
            {deltaPct !== undefined && (
              <span className="text-xs text-success">
                ({deltaPct >= 0 ? "+" : ""}
                {deltaPct.toFixed(1)}%)
              </span>
            )}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>目标分 / 试验</span>
            <Target className="h-3.5 w-3.5" />
          </div>
          <div className="mt-1 flex items-center gap-1.5 font-mono text-sm font-medium tabular-nums">
            <span>{summary.targetScore ?? "无硬目标"}</span>
            {summary.targetReached && <Badge variant="success">已达标</Badge>}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            保留 {summary.trials.kept} · 回滚 {summary.trials.reverted} · 报错 {summary.trials.evalErrors}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">连续无改进 / 换方向</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 font-mono text-sm font-medium tabular-nums">
            <span className="whitespace-nowrap">
              无改进 {summary.plateau}/{summary.maxPlateau}
            </span>
            <span className="whitespace-nowrap">
              换方向 {summary.pivots}/{summary.maxPivots}
            </span>
          </div>
          {summary.pivotPending && (
            <div className="mt-1">
              <Badge variant="warning">待换方向探索</Badge>
            </div>
          )}
        </div>
      </div>

      {/* Pure SVG Score Curve */}
      <OptimizeScoreChart
        direction={summary.direction}
        targetScore={summary.targetScore}
        trials={trials}
        onInspectRoundDiff={onInspectRoundDiff}
      />

      {/* Trials breakdown table */}
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-border bg-secondary/45 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">轮次</th>
              <th className="px-3 py-2 font-medium">结果</th>
              <th className="px-3 py-2 font-medium">分数 / Δ</th>
              <th className="px-3 py-2 font-medium">假设与改动摘要</th>
              <th className="px-3 py-2 font-medium">耗时</th>
              <th className="px-3 py-2 font-medium text-right">代码变更</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {trials.map((trial) => (
              <tr key={trial.round} className="hover:bg-accent/35">
                <td className="px-3 py-2.5 font-mono font-medium tabular-nums">R{trial.round}</td>
                <td className="px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge
                      variant={
                        trial.outcome === "kept"
                          ? "success"
                          : trial.outcome === "eval_error"
                            ? "destructive"
                            : "outline"
                      }
                    >
                      {trialOutcomeLabelZh(trial.outcome)}
                    </Badge>
                    {trial.pivotTriggered && <Badge variant="warning">换方向探索</Badge>}
                    {trial.targetReached && <Badge variant="info">已达标</Badge>}
                  </div>
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums">
                  <div>{trial.score !== undefined ? trial.score : "—"}</div>
                  {trial.deltaFromIncumbent !== undefined && (
                    <div className="text-xs text-muted-foreground">
                      {trial.deltaFromIncumbent >= 0 ? `+${trial.deltaFromIncumbent}` : trial.deltaFromIncumbent}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5 max-w-[360px]">
                  <div className="font-medium text-foreground">{trial.hypothesis}</div>
                  {trial.changeSummary && (
                    <div className="mt-0.5 text-xs text-muted-foreground">{trial.changeSummary}</div>
                  )}
                  {trial.metrics && Object.keys(trial.metrics).length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {Object.entries(trial.metrics).map(([k, v]) => (
                        <span
                          key={k}
                          className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                        >
                          {k}={String(v)}
                        </span>
                      ))}
                    </div>
                  )}
                  {(trial.feedback || trial.error) && (
                    <div className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                      {trial.error ?? trial.feedback}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                  {formatTrialDurationZh(trial.durationMs)}
                </td>
                <td className="px-3 py-2.5 text-right">
                  {trial.sha ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => onInspectRoundDiff(trial.sha!, trial.round)}
                    >
                      <GitCommitHorizontal className="h-3.5 w-3.5" />
                      {trial.sha.slice(0, 7)}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
