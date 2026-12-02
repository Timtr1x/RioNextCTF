import type { TSecChallenge } from "./api.ts";
import type { ProviderCatalog } from "../provider/catalog.ts";
import { postJson, type FetchFn } from "../provider/client.ts";
import { resolveSlot } from "../provider/router.ts";
import { buildProtocolBody, extractText } from "../provider/transform.ts";

export type StrategyAction = "start" | "hint" | "reset" | "close";

export interface StrategyChallenge {
  challenge: TSecChallenge;
  phase: string;
  elapsedMs: number;
  wrongAttempts: number;
  hintRequested: boolean;
  resetCount: number;
  recentHints: string[];
  lastError?: string;
}

export interface StrategyInput {
  now: number;
  maxActive: number;
  hintAfterMs: number;
  challenges: StrategyChallenge[];
}

export interface StrategyDecision {
  start: string[];
  hint: string[];
  reset: string[];
  close: string[];
  rationale: string;
}

const ACTIONS: readonly StrategyAction[] = ["start", "hint", "reset", "close"];
const RATIONALE_LIMIT = 1000;
const ACTIVE_STATUSES: Record<TSecChallenge["container_status"], boolean> = {
  pending: true,
  available: true,
  stop_pending: true,
  stopped: false,
};

function firstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const strings = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return [...new Set(strings)];
}

function parseDecision(text: string): StrategyDecision | null {
  const block = firstJsonObject(text);
  if (!block) return null;
  try {
    const value: unknown = JSON.parse(block);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const decision: StrategyDecision = { start: [], hint: [], reset: [], close: [], rationale: "" };
    for (const action of ACTIONS) decision[action] = stringList(object[action]);
    decision.rationale = typeof object.rationale === "string"
      ? object.rationale.trim().slice(0, RATIONALE_LIMIT)
      : "";
    return decision;
  } catch {
    return null;
  }
}

/** Extract the first JSON object without requiring a clean model response. */
export function parseStrategyDecision(text: string): StrategyDecision {
  return parseDecision(text) ?? { start: [], hint: [], reset: [], close: [], rationale: "" };
}

/** A conservative, model-free scheduler used whenever the strategist is absent or fails. */
export function deterministicStrategy(input: StrategyInput): StrategyDecision {
  const active = input.challenges.filter((item) => ACTIVE_STATUSES[item.challenge.container_status]).length;
  const capacity = Math.max(0, input.maxActive - active);
  const startable = input.challenges
    .filter((item) => !item.challenge.is_completed && item.challenge.container_status === "stopped")
    .sort((a, b) => {
      const partial = Number(b.challenge.correct_flag_count > 0) - Number(a.challenge.correct_flag_count > 0);
      if (partial !== 0) return partial;
      const level = a.challenge.level - b.challenge.level;
      if (level !== 0) return level;
      const score = b.challenge.total_score - a.challenge.total_score;
      if (score !== 0) return score;
      return a.challenge.unique_code.localeCompare(b.challenge.unique_code);
    });
  const start = startable.slice(0, capacity).map((item) => item.challenge.unique_code);
  const hint = input.challenges
    .filter((item) =>
      !item.challenge.is_completed
      && ACTIVE_STATUSES[item.challenge.container_status]
      && item.elapsedMs >= input.hintAfterMs
      && !item.hintRequested
    )
    .map((item) => item.challenge.unique_code);
  return {
    start,
    hint,
    reset: [],
    close: [],
    rationale: `Fallback: ${start.length} start(s) within ${capacity} free slot(s); ${hint.length} elapsed active challenge(s) need a hint.`,
  };
}

/** Only an explicitly assigned strategist model may drive this advisor. */
export function hasStrategistSlot(catalog: ProviderCatalog): boolean {
  return Boolean(catalog.slots().find((slot) => slot.slot === "strategist")?.model_id);
}

function buildPrompt(input: StrategyInput): string {
  const challenges = input.challenges.map((item) => ({
    code: item.challenge.unique_code,
    completed: item.challenge.is_completed,
    progress: {
      correctFlags: item.challenge.correct_flag_count,
      totalFlags: item.challenge.flag_count,
    },
    score: item.challenge.total_score,
    difficulty: item.challenge.difficulty,
    level: item.challenge.level,
    containerStatus: item.challenge.container_status,
    phase: item.phase,
    elapsedMs: item.elapsedMs,
    wrongAttempts: item.wrongAttempts,
    resetCount: item.resetCount,
    hintRequested: item.hintRequested,
    recentHintCount: item.recentHints.length,
    hasLastError: Boolean(item.lastError),
  }));
  return [
    "你是 TSecBench 的全自动策略调度器。只调度题目，不求解，不调用工具。",
    "严格只输出一个 JSON 对象，不要 Markdown 或其他文字：",
    '{"start":[],"hint":[],"reset":[],"close":[],"rationale":"简短决策依据"}',
    "所有数组只能包含下方列出的题目 code；同一动作中 code 不得重复。绝不操作已完成题目。",
    "start 仅能启动 stopped 题目，按部分已解优先、低 level 优先、同 level 高 score 优先排序，且不能超过剩余容量。",
    `hint 仅能用于已运行 ${input.hintAfterMs}ms 且 hintRequested=false 的未完成活跃题目。`,
    "reset 用于环境损坏或长期停滞的题目；close 用于低价值且长期停滞、不值得继续占用容量的题目。",
    `now=${input.now}; maxActive=${input.maxActive}; remainingCapacity=${Math.max(0, input.maxActive - input.challenges.filter((item) => ACTIVE_STATUSES[item.challenge.container_status]).length)}`,
    "题目状态如下（只含调度元数据，不含 flag 值）：",
    JSON.stringify(challenges),
  ].join("\n");
}

export class TSecStrategyAgent {
  constructor(
    private readonly catalog: ProviderCatalog,
    private readonly opts: { fetchFn?: FetchFn; timeoutMs?: number } = {},
  ) {}

  async decide(input: StrategyInput): Promise<StrategyDecision | null> {
    try {
      const assignment = this.catalog.slots().find((slot) => slot.slot === "strategist");
      if (!assignment?.model_id) return null;
      const route = resolveSlot(this.catalog, "strategist");
      // resolveSlot normally falls back to solver; that is forbidden for this advisor.
      if (route.fallback_from !== null || route.model.id !== assignment.model_id) return null;
      const apiKey = this.catalog.apiKey(route.provider.id);
      if (!apiKey) return null;
      const response = await postJson({
        url: route.provider.base_url,
        protocol: route.provider.protocol,
        apiKey,
        body: buildProtocolBody(route.provider.protocol, {
          model: route.model.name,
          max_tokens: 8192,
          user: buildPrompt(input),
          thinking: "on",
          thinking_level: "high",
        }),
        fetchFn: this.opts.fetchFn,
        timeoutMs: this.opts.timeoutMs ?? 60_000,
      });
      if (!response.ok) return null;
      const text = extractText(route.provider.protocol, response.json);
      if (!text.trim()) return null;
      return parseDecision(text);
    } catch {
      return null;
    }
  }
}
