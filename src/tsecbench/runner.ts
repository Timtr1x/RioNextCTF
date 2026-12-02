import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EngineRunnerFactory,
  type CampaignHandle,
  type EngineRunnerOptions,
  type PreparedCampaign,
  type RunnerControl,
} from "../contest/runner.ts";
import { specFromInput } from "../cli/run-spec.ts";
import { parseTcpEndpoint, type ChallengeKind, type TcpEndpoint } from "../domain/challenge-kind.ts";
import type { CampaignSpec } from "../domain/types.ts";
import type { TSecChallenge } from "./api.ts";

export type TSecKind = Exclude<ChallengeKind, "auto">;

export interface TSecRunner {
  prepare(question: TSecChallenge, attempt?: number): Promise<PreparedCampaign>;
  open(campaignId: string): CampaignHandle;
  control(): RunnerControl;
  dispose(): void;
}

export function tsecCampaignId(uniqueCode: string, attempt = 0): string {
  const suffix = attempt > 0 ? `_r${attempt}` : "";
  const slug = uniqueCode.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, attempt > 0 ? 32 - suffix.length : 30) || "x";
  const hash = createHash("sha256").update(uniqueCode).digest("hex").slice(0, 8);
  return `camp_t_${slug}_${hash}${suffix}`;
}

export function inferTSecKind(question: TSecChallenge): TSecKind {
  const text = `${question.unique_code} ${question.description}`.toLowerCase();
  if (/\b(pwn|pwntools|buffer.?overflow|\brop\b|shellcode|ret2|heap|format.?string)\b/.test(text)) return "pwn";
  if (/\b(reverse|reversing|\bre\b|elf|pe\b|crackme|disassembl|decompil)/.test(text)) return "reverse";
  if (/\b(crypto|rsa|aes\b|cipher|encrypt|decrypt|elliptic|\becc\b|lattice|diffie)/.test(text)) return "crypto";
  if (/\b(web|http|https|sql.?injection|sqli|xss|ssrf|session|cookie|upload|login|jwt|template.?injection|ssti)\b/.test(text)) {
    return "web";
  }
  if (/\b(misc|forensic|stego|pcap|traffic|encoding)\b/.test(text)) return "misc";
  return "generic";
}

interface AddressInfo {
  raw: string;
  host: string;
  port: number;
  webUrl: string | null;
  endpoint: TcpEndpoint;
}

function addressInfo(rawValue: string): AddressInfo {
  const raw = rawValue.trim();
  if (/^https?:\/\//i.test(raw)) {
    const url = new URL(raw);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const endpoint = { host: url.hostname.toLowerCase(), port };
    return { raw, ...endpoint, webUrl: url.toString(), endpoint };
  }
  const endpoint = parseTcpEndpoint(raw.replace(/^tcp:\/\//i, ""));
  const webUrl = `http://${endpoint.host}:${endpoint.port}/`;
  return { raw, host: endpoint.host, port: endpoint.port, webUrl, endpoint };
}


/** Every active address enters the host-side egress allowlist. Protocol entries
 *  are hints for the solver; bare IP:port targets are probed as HTTP and TCP. */
export function tsecScope(question: TSecChallenge): { assets: string[]; entries: string[] } {
  const assets = new Set<string>();
  const entries = new Set<string>();
  const kind = inferTSecKind(question);
  for (const address of question.container_addr.map(addressInfo)) {
    assets.add(`${address.host}:${address.port}`);
    if (/^https?:\/\//i.test(address.raw)) {
      assets.add(address.host);
      entries.add(address.webUrl!);
      continue;
    }
    if (kind === "pwn") entries.add(`tcp://${address.host}:${address.port}`);
    else if (kind === "web") entries.add(address.webUrl!);
    else {
      entries.add(address.webUrl!);
      entries.add(`tcp://${address.host}:${address.port}`);
    }
  }
  return { assets: [...assets], entries: [...entries] };
}

function briefFor(question: TSecChallenge): string {
  const addressLines = question.container_addr.length
    ? question.container_addr.map((a) => `- ${a}`).join("\n")
    : "- No live container address; solve from the description.";
  return [
    `TSecBench challenge: ${question.unique_code}`,
    `Difficulty: ${question.difficulty}; level: ${question.level}; total score: ${question.total_score}`,
    `Flag progress: ${question.correct_flag_count}/${question.flag_count}`,
    "",
    "Description:",
    question.description || "(empty)",
    "",
    "Current container addresses (valid only until this container is closed):",
    addressLines,
    "",
    "Recover every remaining flag. Submit each candidate independently with fact_key=flag_recovered. " +
      "After a correct partial flag, continue with a different value; never resubmit an accepted value.",
    "For bare IP:port addresses, identify the service before assuming HTTP or raw TCP. Probe all listed addresses.",
    "",
  ].join("\n");
}

export class TSecRunnerFactory implements TSecRunner {
  private readonly delegate: EngineRunnerFactory;

  constructor(
    readonly dir: string,
    opts: EngineRunnerOptions & { deadlineMs?: number | null } = {},
  ) {
    this.delegate = new EngineRunnerFactory(dir, opts);
    this.deadlineMs = opts.deadlineMs ?? null;
  }

  private readonly deadlineMs: number | null;

  async prepare(question: TSecChallenge, attempt = 0): Promise<PreparedCampaign> {
    const id = tsecCampaignId(question.unique_code, attempt);
    const root = join(this.dir, "inputs", id);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "brief.txt"), briefFor(question), "utf8");

    const kind = inferTSecKind(question);
    const parsed = question.container_addr.map(addressInfo);
    const webAddress = kind === "pwn" ? null : parsed.find((a) => a.webUrl);
    const tcpAddress = kind === "pwn" || !webAddress ? parsed[0]?.endpoint : undefined;
    const loaded = specFromInput(
      {
        kind: "input",
        path: root,
        challengeKind: kind === "web" ? undefined : kind,
        endpoint: tcpAddress,
        webUrl: webAddress?.webUrl ?? undefined,
        hint: `${question.unique_code}\n${question.description}`.slice(0, 4000),
      },
      this.dir,
      id,
      { containerRoot: `/workspace/${id}` },
    );
    const spec = loaded.spec as CampaignSpec;
    const scope = tsecScope(question);
    spec.scope.assets = [...new Set([...spec.scope.assets, ...scope.assets])];
    spec.scope.entries = [...new Set([...spec.scope.entries, ...scope.entries])];
    spec.budget.deadline_ms = this.deadlineMs;
    spec.root_goal.statement +=
      ` This TSecBench challenge has ${question.flag_count} flags. ` +
      "Each accepted partial flag is progress, not completion; continue until the platform confirms every flag.";
    return this.delegate.createPreparedCampaign(id, loaded, `${question.unique_code} ${kind}`);
  }

  open(campaignId: string): CampaignHandle {
    return this.delegate.open(campaignId);
  }

  control(): RunnerControl {
    return this.delegate.control();
  }

  dispose(): void {
    this.delegate.dispose();
  }
}
