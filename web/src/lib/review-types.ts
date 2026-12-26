export type PrimaryView = "chat" | "tasks" | "runs" | "memory" | "events" | "skills-mcp";

export type TaskMode = "standard" | "optimize" | "compete" | "evolve";
export type TaskState = "queued" | "running" | "waiting" | "paused" | "completed" | "cancelled";
export type TaskAttention = "ask" | "paused" | "frozen" | "stalled";

export type TaskWaiting =
  | { kind: "work"; since: string }
  | { kind: "user"; question: string; since: string }
  | { kind: "time"; until: string; since: string };

export interface TaskPaused {
  by: "user" | "runtime";
  reason: string;
  at: string;
}

export interface TaskUsage {
  startedAt: string;
  steps: number;
  usd: number;
  usdEstimated: boolean;
  unknownCostCount?: number;
}

export interface TaskBudget {
  steps: number;
  usd: number;
}

export interface TaskLiveStep {
  seq: number;
  startedAt: number;
  tool?: { summary: string; startedAt: number };
  toolsDone: number;
}

export interface TaskPendingWork {
  ref: string;
  kind: "delegation" | "job";
  label: string;
  startedAt: number;
  lastOutputAt?: number;
  stalled: boolean;
}

export interface TaskOptimizeSummary {
  direction: "min" | "max";
  baselineScore?: number;
  incumbentScore?: number;
  incumbentRound?: number;
  incumbentSha?: string;
  targetScore?: number;
  targetReached?: boolean;
  trials: { total: number; kept: number; reverted: number; evalErrors: number };
  plateau: number;
  maxPlateau: number;
  pivots: number;
  maxPivots: number;
  pivotPending?: boolean;
}

export interface TaskSummary {
  id: string;
  title: string;
  mode: TaskMode;
  archived: boolean;
  readable: boolean;
  state: TaskState;
  waiting?: TaskWaiting;
  paused?: TaskPaused;
  outcome?: "completed" | "cancelled";
  closedAt?: string;
  frozen: boolean;
  closing: boolean;
  channel?: string;
  channelLabel?: string;
  origin?: string;
  usage: TaskUsage;
  budget: TaskBudget;
  step?: TaskLiveStep;
  pending: TaskPendingWork[];
  items?: {
    total: number;
    done: number;
    blocked: number;
    current?: { id: string; status: "todo" | "done" | "blocked" | "dropped"; text: string };
  };
  latestStall?: { ref: string; silentMinutes: number; ts: string };
  optimize?: TaskOptimizeSummary;
  attention: TaskAttention | null;
}

export interface TaskListResponse {
  desk: string;
  active: TaskSummary[];
  archived: TaskSummary[];
  archivedTotal: number;
  archivedHasMore: boolean;
}

export interface TaskItem {
  id: string;
  status: "todo" | "done" | "blocked" | "dropped";
  text: string;
  dodRefs: number[];
  lineIndex: number;
}

export interface TaskWorktreeRef {
  source: string;
  label: string;
  runId?: string;
  agent?: string;
  item?: string;
  purpose?: "work" | "verify";
  repoRoot?: string;
  worktreePath: string;
  branch: string | null;
  baseHead?: string;
  headSha?: string;
  changedFileCount?: number;
  dirty?: boolean;
  cleaned?: boolean;
  exists: boolean;
}

export interface TaskVerdictRef {
  ref: string;
  agent?: string;
  item?: string;
  verdict?: "pass" | "fail";
  verdictMissing?: boolean;
  status: string;
  ts: string;
}

export interface OptimizeBaselineRecord {
  kind: "baseline";
  ts: string;
  baseHead: string;
  branch: string;
  worktreePath: string;
  immutableHashes: Record<string, string>;
}

export interface OptimizeTrialRecord {
  kind: "trial";
  round: number;
  ts: string;
  hypothesis: string;
  changeSummary: string;
  outcome: "kept" | "reverted" | "eval_error";
  score?: number;
  deltaFromIncumbent?: number;
  sha?: string;
  metrics?: Record<string, number | string | boolean>;
  feedback?: string;
  error?: string;
  durationMs: number;
  pivotTriggered?: boolean;
  targetReached?: boolean;
}

export type OptimizeLedgerRecord = OptimizeBaselineRecord | OptimizeTrialRecord;

export interface TaskDetailResponse {
  desk: string;
  summary: TaskSummary;
  fields: Record<string, unknown>;
  body: string;
  items: TaskItem[];
  contractRawUrl: string;
  boundRuns: RunSummary[];
  boundJobs: JobSummary[];
  worktrees: TaskWorktreeRef[];
  optimizeLedger?: OptimizeLedgerRecord[];
  verdicts: TaskVerdictRef[];
}

export interface TaskLogRecord {
  ts: string;
  kind: string;
  id?: string;
  seq?: number;
  reason?: string;
  brief?: string;
  result?: string;
  next?: string;
  note?: string;
  tools?: string[];
  usd?: number;
  error?: string;
  ref?: string;
  item?: string;
  agent?: string;
  purpose?: "work" | "verify";
  label?: string;
  status?: string;
  failureKind?: string;
  verdict?: "pass" | "fail";
  verdictMissing?: boolean;
  output?: string;
  tail?: string;
  activity?: string;
  silentMinutes?: number;
  from?: string;
  channel?: string;
  text?: string;
  question?: string;
  until?: string;
  delivered?: boolean;
  by?: string;
  grants?: Partial<TaskBudget>;
  outcome?: string;
  durationMs?: number;
  exitCode?: number;
}

export interface TaskLogPageResponse {
  desk: string;
  taskId: string;
  archived: boolean;
  total: number;
  hasMore: boolean;
  nextBeforeSeq?: number;
  entries: Array<{ index: number; record: TaskLogRecord }>;
}

export type DiffFileStatus = "A" | "M" | "D" | "R" | "C" | "?";

export interface DiffFileSummary {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  untracked?: boolean;
  tooLarge?: boolean;
  sizeBytes?: number;
}

export interface DiffHunkLine {
  type: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffHunkLine[];
}

export interface DiffFilePatch {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  truncatedReason?: string;
  lineCount: number;
  byteLength: number;
  hunks: DiffHunk[];
}

export interface DiffResultResponse {
  source: string;
  repoRoot: string;
  worktreePath?: string;
  worktreeExists: boolean;
  cleanedFallback: boolean;
  branch: string | null;
  baseHead: string;
  headSha?: string;
  rev?: string;
  dirty: boolean;
  totalFiles: number;
  filesTruncated: boolean;
  files: DiffFileSummary[];
  patch?: DiffFilePatch;
  commands: {
    diff: string;
    merge?: string;
    cherryPick?: string;
    status?: string;
  };
}

export interface ManagedWorktreeSummary {
  path: string;
  baseHead: string;
  branch: string | null;
  headSha: string;
  changedFiles: string[];
  dirty: boolean;
  cleaned: boolean;
}

export interface RunSummary {
  runId: string;
  channelId: string;
  runtime: "internal" | "external";
  harness?: string;
  agent: string;
  label: string;
  source: "predefined" | "inline";
  model?: string;
  purpose: "work" | "verify";
  taskId?: string;
  item?: string;
  status: "running" | "completed" | "failed" | "cancelled" | "lost";
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  durationEstimated?: boolean;
  stalled: boolean;
  cpuActive?: boolean;
  canSteer: boolean;
  turns?: number;
  toolCalls?: number;
  usd?: number;
  costKnown: boolean;
  usageKnown: boolean;
  failureKind?: string;
  failureReason?: string;
  failurePreExecution?: boolean;
  verificationVerdict?: "pass" | "fail";
  verdictMissing?: boolean;
  executionSummary?: string;
  latestProgressNote?: { seq: number; summary: string; at: number };
  worktree?: ManagedWorktreeSummary;
  resumedFrom?: string;
  outputRawUrl?: string;
}

export interface RunDetailResponse {
  desk: string;
  run: RunSummary;
  tools: string[];
  workingDirectory: string;
  artifactDir: string;
  workspaceSummary?: string;
  invocationWarnings?: string[];
  cliVersion?: string;
  parserVersion?: number;
  sessionId?: string;
  resumable?: boolean;
  mutates?: string;
  artifacts: Array<{ name: string; bytes: number; rawUrl?: string }>;
}

export interface OutputSliceResponse {
  id: string;
  stream: "output" | "stderr" | "job";
  filePath?: string;
  rawUrl?: string;
  text: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  truncated: boolean;
  hasMore: boolean;
  fromTail: boolean;
}

export interface JobSummary {
  id: string;
  label: string;
  command: string;
  status: "running" | "completed" | "failed" | "cancelled" | "lost";
  startedAt: number;
  durationMs: number;
  exitCode?: number;
  timeoutSeconds: number;
  taskId?: string;
  channelId: string;
}

export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryOverview {
  total: number;
  byType: Record<MemoryType, number>;
  probationaryCount: number;
  earliestExpires?: string;
  staleCount: number;
  malformedCount: number;
  lastReflectAt?: string;
  indexUnits: number;
  indexMaxUnits: number;
  indexOverBudget: boolean;
}

export interface MemoryEntrySummary {
  name: string;
  type: MemoryType;
  description: string;
  source: "user" | "agent" | "migrated";
  created: string;
  updated: string;
  confirmed?: string;
  expires?: string;
  malformed: boolean;
  stale: boolean;
  hasBody: boolean;
  rawUrl: string;
}

export interface MemoryDetailResponse extends MemoryEntrySummary {
  body: string;
}

export interface MemoryListResponse {
  desk: string;
  overview: MemoryOverview;
  entries: MemoryEntrySummary[];
}

export interface JournalListResponse {
  desk: string;
  dates: string[];
  latestDate?: string;
  latestContent?: string;
  latestRawUrl?: string;
}

export interface JournalDayResponse {
  desk: string;
  date: string;
  content: string;
  rawUrl: string;
}

export interface EventTriggerInfo {
  endpointPath: string;
  auth: "webapi" | "hmac-sha256";
  secretEnv?: string;
  secretConfigured?: boolean;
  signatureHeader?: string;
  dedupeHeader?: string;
  dedupeField?: string;
  dedupeWindowSec: number;
  cooldownSec: number;
  curlSnippet: string;
}

export interface EventItem {
  name: string;
  type: "one-shot" | "periodic" | "trigger" | "invalid";
  valid: boolean;
  error?: string;
  hasRecentError: boolean;
  channelId?: string;
  channelLabel?: string;
  channelBound: boolean;
  schedule?: string;
  at?: string;
  nextRunAt?: string;
  payloadKind?: "text" | "task";
  payloadPreview?: string;
  hasPreAction: boolean;
  preActionCommand?: string;
  trigger?: EventTriggerInfo;
  rawJson?: string;
}

export interface EventHistoryRecord {
  ts: string;
  eventName: string;
  eventType: string;
  desk: string;
  channelId?: string;
  action: string;
  result: "ok" | "error" | "skipped";
  reason?: string;
  nextRunAt?: string;
  textPreview?: string;
}

export interface SkillItem {
  name: string;
  description: string;
  source: "workspace" | "user";
  filePath: string;
  baseDir: string;
  shadowedCount: number;
}

export interface SkillDiagnostic {
  type: string;
  source: "workspace" | "user";
  name?: string;
  path?: string;
  rejected?: boolean;
  message: string;
}

export interface SkillsListResponse {
  skills: SkillItem[];
  diagnostics: SkillDiagnostic[];
}

export interface SkillDetailResponse {
  skill: SkillItem;
  content: string;
}

export interface McpServerStatus {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  description?: string;
  state: "idle" | "connecting" | "connected" | "disconnected" | "failed" | "closed";
  toolCount?: number;
  error?: string;
  missingEnvVars?: string[];
  target: string;
}

export interface McpStatusResponse {
  servers: McpServerStatus[];
  refreshedAt: string;
}
