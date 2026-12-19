/** Shared contracts. Every module implements the function types listed at the bottom. */

export type Language = "TypeScript" | "Tsx" | "JavaScript" | "Python";
export type AgentName = "claude" | "codex" | "grok" | "custom";

/** An error meant for the person: one clear line, plus an optional hint. */
export class ScarlintError extends Error {
  readonly hint: string | undefined;
  readonly exitCode: number;
  constructor(message: string, hint?: string, exitCode = 1) {
    super(message);
    this.name = "ScarlintError";
    this.hint = hint;
    this.exitCode = exitCode;
  }
}

/** 1-based inclusive line range. `count: 0` is a pure insertion/deletion point after `start`. */
export interface LineRange {
  start: number;
  count: number;
}

export interface Hunk {
  old: LineRange;
  new: LineRange;
}

export interface ChangedFile {
  /** Path after the change, "/"-separated, relative to the repo root. */
  path: string;
  oldPath: string;
  before: string;
  after: string;
  hunks: Hunk[];
}

export interface ChangeSet {
  /** Value stored in metadata.scarlint.source, e.g. "commit 1a2b3c4d". */
  source: string;
  files: ChangedFile[];
  /** Unified diff of the kept files, not yet redacted. */
  diff: string;
  /** Commit subject and body, or "". */
  message: string;
}

export type ChangeSource =
  | { kind: "auto" }
  | { kind: "commit"; rev: string }
  | { kind: "staged" }
  | { kind: "worktree" };

export interface Finding {
  ruleId: string;
  severity: string;
  message: string;
  /** "/"-separated, relative to the scan root. */
  file: string;
  /** 1-based. */
  line: number;
  column: number;
  endLine: number;
  endColumn?: number;
  text: string;
}

export interface Examples {
  valid: string[];
  invalid: string[];
}

export interface Candidate {
  ruleYaml: string;
  examples: Examples;
}

export type AgentReply =
  | { decision: "rule"; reason: string; candidate: Candidate }
  | {
      decision: "not_expressible";
      reason: string;
      fallback: { kind: "unit_test" | "type_check" | "agents_md"; suggestion: string };
    };

export interface RuleDocument {
  id: string;
  language: Language;
  /** Complete ast-grep YAML for this one document, including metadata. */
  yaml: string;
  examples?: Examples;
}

export interface AcceptedCandidate {
  id: string;
  message: string;
  severity: "error" | "warning";
  documents: RuleDocument[];
  examples: Examples;
  /** Matches that already exist elsewhere in the repo. */
  existing: Finding[];
  filesScanned: number;
  scanMs: number;
  notes: string[];
  independentFailed?: boolean;
  fitFailed?: boolean;
}

export type VerifyResult =
  | { ok: true; accepted: AcceptedCandidate }
  | { ok: false; failures: string[] };

export interface VerifyOptions {
  root: string;
  candidate: Candidate;
  /** Maximum existing findings outside changed lines. Defaults to 10. */
  maxExisting?: number;
  allLanguageVariants?: boolean;
  /** Absent when learning from a description only. */
  change?: ChangeSet;
  source: string;
  /** YYYY-MM-DD */
  created: string;
}

export interface LearnOptions {
  importing?: boolean;
  assess?: (accepted: AcceptedCandidate, lastAttempt: boolean) => string[] | Promise<string[]>;
  root: string;
  source: ChangeSource | null;
  description: string;
  agent: AgentName | "auto";
  timeoutMs: number;
  created: string;
  log: (line: string) => void;
}

export type LearnResult =
  | { kind: "accepted"; accepted: AcceptedCandidate; change?: ChangeSet }
  | { kind: "not_expressible"; reason: string; fallback: { kind: string; suggestion: string } }
  | { kind: "failed"; failures: string[] };

/* A: src/astgrep.ts */
export type ScanTarget = { ruleFile: string } | { config: string };
export type Scan = (cwd: string, target: ScanTarget, paths: string[]) => Promise<Finding[]>;
export type RunRuleTests = (configFile: string) => Promise<{ ok: boolean; output: string }>;
export type LanguageOf = (path: string) => Language | null;

/* A: src/git.ts */
export type RepoRoot = (cwd: string) => Promise<string>;
export type CollectChange = (root: string, source: ChangeSource) => Promise<ChangeSet>;
export type TrackedFiles = (root: string) => Promise<string[]>;
/** New-side hunks per file, against HEAD (or the empty tree). */
export type ChangedHunks = (root: string, opts: { staged: boolean; paths?: string[]; revisions?: [string, string?]; worktreeDeletes?: Set<string> }) => Promise<Map<string, Hunk[]>>;
/** Writes index contents of `paths` below `dest`. */
export type ExportIndex = (root: string, paths: string[], dest: string, commit?: string, listing?: string) => Promise<void>;
/** Runs git with an argv array and returns stdout; throws ScarlintError on a non-zero exit. */
export type Git = (root: string, args: string[], input?: string) => Promise<string>;

/* A: src/redact.ts */
export type Redact = (text: string) => { text: string; count: number };
export type HasSecret = (text: string) => boolean;

/* A: src/verify.ts  (schema checks live in src/schema.ts) */
export type Verify = (opts: VerifyOptions) => Promise<VerifyResult>;
/** True when a finding overlaps any new-side (or old-side) hunk range. */
export type Touches = (f: Pick<Finding, "line" | "endLine">, hunks: Hunk[], side: "old" | "new") => boolean;

/* B: src/agents.ts, src/prompt.ts, src/learn.ts */
export interface Agent {
  name: AgentName;
  /** Sends one prompt, returns the raw answer. */
  ask: (prompt: string) => Promise<string>;
}
export type ResolveAgent = (name: AgentName | "auto", timeoutMs: number) => Promise<Agent>;
export type BuildPrompt = (input: {
  diff: string;
  description: string;
  commitMessage: string;
  languages: Language[];
  previous?: { reply: string; failures: string[] };
}) => string;
export type ParseReply = (raw: string) => AgentReply;
/** `deps` lets tests replace the agent. */
export type Learn = (opts: LearnOptions, deps?: { agent?: Agent }) => Promise<LearnResult>;

/* C: src/store.ts */
export interface StoredRule {
  id: string;
  file: string;
  language: string;
  severity: string;
  message: string;
  files: string[];
  created: string | null;
  source: string | null;
  hits: number;
}
export type EnsureLayout = (root: string) => Promise<string[]>;
export type SaveRule = (root: string, accepted: AcceptedCandidate, options?: { exactId?: boolean }) => Promise<string[]>;
export type ListRules = (root: string) => Promise<StoredRule[]>;
export type RecordHits = (root: string, findings: Finding[]) => Promise<void>;
