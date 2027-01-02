/** Frontend wire DTOs for Tasks, Runs/Jobs, Memory/Journal/Evolutions, Events, Skills/MCP/SubAgents, and Workspace review. */

export type PrimaryView = "chat" | "tasks" | "runs" | "memory" | "events" | "skills-mcp";

// === Worktree Diff ===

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

export interface DiffHostCommands {
  diff: string;
  merge?: string;
  cherryPick?: string;
  status?: string;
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
  commands: DiffHostCommands;
}

// === Workspace Browsing, Live Git & Private Input ===

export interface DeskDirEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  sizeBytes?: number;
  mtimeMs?: number;
}

export interface DeskTreeResponse {
  desk: string;
  scope: "cwd" | "desk";
  path: string;
  entries: DeskDirEntry[];
  truncated: boolean;
}

export interface FileSuggestion {
  path: string;
  name: string;
  dir: string;
  tracked: boolean;
}

export interface FileSuggestionsResponse {
  desk: string;
  mode: "tracked" | "all";
  query: string;
  suggestions: FileSuggestion[];
  truncated: boolean;
}

export interface DeskGitStatusFile {
  path: string;
  oldPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  status: DiffFileStatus;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflict: boolean;
}

export interface DeskGitStatusResponse {
  desk: string;
  cwd: string;
  isGitRepo: boolean;
  repoRoot?: string;
  branch?: string;
  headSha?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  dirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictCount: number;
  files: DeskGitStatusFile[];
  truncated: boolean;
}

export type DeskGitDiffScope = "all" | "staged" | "unstaged";

export interface DeskGitDiffResponse {
  desk: string;
  cwd: string;
  isGitRepo: boolean;
  repoRoot?: string;
  branch?: string;
  scope: DeskGitDiffScope;
  dirty: boolean;
  totalFiles: number;
  filesTruncated: boolean;
  files: DiffFileSummary[];
  patch?: DiffFilePatch;
  commands: DiffHostCommands;
}

export interface QueuedResponseSummary {
  id: string;
  status: "queued";
  createdAt: number;
  preview: string;
}

export interface ConversationSnapshotResponse {
  conversationId: string;
  streamEpoch: string;
  streamSeq: number;
  items: unknown[];
  hasMore: boolean;
  oldestCursor: string | null;
  activeResponseIds: string[];
  queuedResponses: QueuedResponseSummary[];
}

export type PrivateInputStatus = "waiting" | "writing" | "saved" | "cancelled" | "expired" | "failed";

export interface PrivateInputSummary {
  id: string;
  conversationId: string;
  desk: string;
  destination: string;
  purpose: string;
  status: PrivateInputStatus;
  createdAt: number;
  expiresAt: number;
  error?: string;
}

// === Tasks, Optimize & Verdicts ===

export type TaskMode = "standard" | "optimize" | "compete" | "evolve";
export type TaskArchiveOutcome = "completed" | "cancelled";
export type TaskState = "queued" | "running" | "waiting" | "paused" | TaskArchiveOutcome;
export type TaskAttention = "ask" | "paused" | "frozen" | "stalled";
export type TaskItemStatus = "todo" | "done" | "blocked" | "dropped";
export type OptimizeDirection = "min" | "max";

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

export interface TaskItem {
  id: string;
  status: TaskItemStatus;
  text: string;
  dodRefs: number[];
  lineIndex: number;
}

export interface OptimizeBaselineRecord {
  kind: "baseline";
  ts: string;
  baseHead: string;
  branch: string;
  worktreePath: string;
  immutableHashes: Record<string, string>;
}

export type OptimizeTrialOutcome = "kept" | "reverted" | "eval_error";

export interface OptimizeTrialRecord {
  kind: "trial";
  round: number;
  ts: string;
  hypothesis: string;
  changeSummary: string;
  outcome: OptimizeTrialOutcome;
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

export interface TaskOptimizeSummary {
  direction: OptimizeDirection;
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
  outcome?: TaskArchiveOutcome;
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
    current?: { id: string; status: TaskItemStatus; text: string };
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

// === SubAgents & Jobs ===

export type RunRuntime = "internal" | "external";
export type RunStatus = "running" | "completed" | "failed" | "cancelled" | "lost";
export type RunHarness = "claude-code" | "codex-cli" | "cursor-cli" | "antigravity-cli" | "pi-cli" | "exec";
export type ExternalFailureKind =
  | "auth_required"
  | "quota_exceeded"
  | "invalid_model"
  | "resume_rejected"
  | "transient_upstream"
  | "schema_drift"
  | "timeout"
  | "runtime_error";

export interface ManagedWorktreeSummary {
  path: string;
  baseHead: string;
  branch: string | null;
  headSha: string;
  changedFiles: string[];
  dirty: boolean;
  cleaned: boolean;
}

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface RunTextPreview {
  text: string;
  truncated: boolean;
  totalBytes: number;
  fromTail?: boolean;
  rawUrl?: string;
}

export interface RunSummary {
  runId: string;
  channelId: string;
  runtime: RunRuntime;
  harness?: RunHarness;
  agent: string;
  label: string;
  source: "predefined" | "inline";
  model?: string;
  purpose: "work" | "verify";
  taskId?: string;
  item?: string;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  durationEstimated?: boolean;
  stalled: boolean;
  cpuActive?: boolean;
  canSteer: boolean;
  turns?: number;
  toolCalls?: number;
  totalTokens?: number;
  usd?: number;
  costKnown: boolean;
  usageKnown: boolean;
  failureKind?: ExternalFailureKind;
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

export interface RunArtifact {
  name: string;
  bytes: number;
  rawUrl?: string;
}

export interface RunDetailResponse {
  desk: string;
  run: RunSummary;
  tools: string[];
  workingDirectory: string;
  artifactDir: string;
  usage?: RunUsage;
  argv?: string[];
  maxWallTimeSec?: number;
  lastOutputAt?: number;
  recentActivity?: string[];
  failureGuidance?: string;
  prompt?: RunTextPreview;
  systemPrompt?: RunTextPreview;
  output?: RunTextPreview;
  stderr?: RunTextPreview;
  workspaceSummary?: string;
  invocationWarnings?: string[];
  cliVersion?: string;
  parserVersion?: number;
  sessionId?: string;
  resumable?: boolean;
  mutates?: string;
  artifacts: RunArtifact[];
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

export type JobStatus = "running" | "completed" | "failed" | "cancelled" | "lost";

export interface JobSummary {
  id: string;
  label: string;
  command: string;
  status: JobStatus;
  startedAt: number;
  durationMs: number;
  exitCode?: number;
  timeoutSeconds: number;
  taskId?: string;
  channelId: string;
}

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

// === Memory, Journal & Evolutions ===

export type MemoryType = "user" | "feedback" | "project" | "reference";
export type MemorySource = "user" | "agent" | "migrated";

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
  boundaryReflect?: {
    pending: number;
    backedOff: number;
    failed: number;
  };
}

export interface MemoryEntrySummary {
  name: string;
  type: MemoryType;
  description: string;
  source: MemorySource;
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

export interface EvolutionFileItem {
  name: string;
  path: string;
  sizeBytes: number;
  rawUrl: string;
}

export interface EvolutionTopicItem {
  topic: string;
  updatedAtMs: number;
  files: EvolutionFileItem[];
  summary?: string;
}

export interface EvolutionsListResponse {
  desk: string;
  topics: EvolutionTopicItem[];
}

// === Events & Triggers ===

export type EventType = "one-shot" | "periodic" | "trigger";

export interface EventTriggerInfo {
  endpointPath: string;
  auth: "webapi" | "hmac-sha256";
  /** Environment variable name only — never the secret value. */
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
  type: EventType | "invalid";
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
  eventPath?: string;
  eventType: string;
  desk: string;
  channelId?: string;
  action: string;
  result: "ok" | "error" | "skipped";
  reason?: string;
  schedule?: string;
  at?: string;
  nextRunAt?: string;
  textPreview?: string;
  preAction?: {
    type: "bash";
    command: string;
    timeoutMs: number;
    exitCode?: number | null;
    durationMs?: number;
  };
  queue?: {
    accepted: boolean;
  };
}

// === Skills, SubAgents & MCP ===

export type SkillSource = "workspace" | "user";

export interface SkillItem {
  name: string;
  description: string;
  source: SkillSource;
  filePath: string;
  baseDir: string;
  shadowedCount: number;
}

export interface SkillDiagnostic {
  type: string;
  source: SkillSource;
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

export interface SubAgentRoleInfo {
  name: string;
  description: string;
  runtime: "internal" | "external";
  builtin?: boolean;
  harness?: string;
  model?: string;
  workload: "light" | "standard" | "heavy";
  mutates: "read" | "write";
  resumable?: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface SubAgentsCatalogResponse {
  roles: SubAgentRoleInfo[];
  warnings: string[];
}

export type McpServerState = "idle" | "connecting" | "connected" | "disconnected" | "failed" | "closed";

export interface McpServerStatus {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  description?: string;
  state: McpServerState;
  toolCount?: number;
  error?: string;
  missingEnvVars?: string[];
  target: string;
}

export interface McpStatusResponse {
  servers: McpServerStatus[];
  refreshedAt: string;
}
