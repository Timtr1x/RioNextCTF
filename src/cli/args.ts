export interface ParsedArgs {
  cmd: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

const ALIASES: Record<string, string> = {
  ls: "list",
  accept: "accept",
  reject: "reject",
  continue: "start",
  "?": "help",
};

const BOOLEAN_FLAGS = new Set([
  "bootstrap",
  "no-bootstrap",
  "concurrent-decide",
  "no-concurrent-decide",
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  let i = 0;
  if (argv[0] === "campaign") i = 1;
  let cmd = "help";
  if (argv[i] && !argv[i]!.startsWith("-")) {
    cmd = argv[i]!;
    i += 1;
  }
  if (/^https?:\/\//i.test(cmd)) {
    flags.url = cmd;
    cmd = "run";
  }
  cmd = ALIASES[cmd] ?? cmd;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") flags.json = true;
    else if (a === "--help" || a === "-h" || a === "--?") flags.help = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const key = a.slice(2, eq);
        const val = a.slice(eq + 1);
        flags[key] = val;
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(key) || !next || next.startsWith("-")) flags[key] = true;
        else {
          flags[key] = next;
          i += 1;
        }
      }
    } else positional.push(a);
  }
  return { cmd, positional, flags };
}

export function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

export function resolveCampaignId(
  flags: Record<string, string | boolean>,
  positional: string[],
  campaigns: { id: string; state: string }[],
): string {
  const fromFlag = flagString(flags, "id");
  if (fromFlag) return fromFlag;
  if (positional[0]) return positional[0];
  if (campaigns.length === 1) return campaigns[0]!.id;
  if (campaigns.length === 0) throw new Error("no campaigns here. rionext run --url <target>");
  const lines = campaigns.map((c) => `  ${c.id}  ${c.state}`).join("\n");
  throw new Error(`multiple campaigns; pass an id:\n${lines}`);
}

export const HELP = `RioNext CLI

  rionext ?                  this guide
  rionext ? provider         provider catalog and keys
  rionext ? kali             Kali image and clones

Windows: .\\rionext.cmd   Linux/macOS: ./rionext or npx rionext
Data dir: .rionext  (override --data-dir or RIONEXT_DATA)
Only one campaign in the dir? omit [id].
CLI reads dist/; after TypeScript changes run npx tsc -p tsconfig.json.

Fully automatic TSecBench (VPN preflight, containers, all flag submits):

  rionext tsecbench run [--slots 3] [--hint-after-minutes 15]
  rionext tsecbench status|stop
  Requires BENCHMARK_TOKEN and BENCHMARK_BASE_URL. No manual accept/reject.

Start a live Kali flag or assessment campaign (solver slot, no spec file):

  rionext run --url http://authorized-target.example/
  rionext run --url http://authorized-target.example/ --mode assessment [--goal "..."]
  rionext http://authorized-target.example/

Or a local CTF challenge (file or directory):

  rionext run --input ./crackme.elf
  rionext run --input ./pwn-dir --endpoint tcp://host:31337
  rionext run --input ./web-src --web-url http://host:8080/
  rionext run --input ./cipher.txt --kind crypto
  rionext run --input ./challenge --hint "task description text"
  rionext run --input-url https://ctf.example/files/task.zip

  --input copies attachments into the workspace with a SHA-256 manifest,
  classifies the challenge (reverse/pwn/misc/crypto/generic) without
  executing it, and seeds a ready step. --kind overrides classification.
  --endpoint adds a tcp service target; --web-url adds a live http(s) app
  (web challenges that also hand out source). --input-url downloads the
  attachment host-side first (browser UA, 120s timeout, 256MB cap), then
  behaves exactly like --input; re-running the same link resumes the same
  campaign. --input/--input-url are mutually exclusive with each other,
  --url, and --spec.

Or a spec file:

  rionext run --spec profiles/demo-lab.json
  rionext run --spec path\to\spec.json --progress-ms 60000

run --url/--input use the solver slot. Same URL or input path again resumes that campaign id.

Campaign:

  rionext list
  rionext status [id]
  rionext start [id]         resume Decide/Execute
  rionext pause|resume|cancel [id]
  rionext accept [id]        human: submitted flag is correct
  rionext reject [id] --text <why> [--continue]
  rionext hint [id] --text <hint>
  rionext revise-budget [id] --max-calls N --max-tokens N
  rionext explain-step [id] --step <step_id>
  rionext reconcile [id] --invocation <inv_id>
  rionext reconcile [id] --invocation <inv_id> --verdict <v> --basis <why>
       [--actual-calls N --actual-tokens N --actual-cost-micro N]
       v = confirmed_not_sent | confirmed_completed | acknowledged_unknown
       All three --actual-* values are required together for confirmed_*
       budget decisions; missing values are never treated as zero.

Inspect:

  rionext facts|steps|findings|events|operations|report [id]
  rionext observations|invocations|coverage|goals|artifacts [id]
  rionext audit [id] [--json]   read-only legacy lifecycle/budget audit
       Never edits the ledger. Reports conflicting settle/reconcile history,
       negative/desynchronized buckets, operation/lock contradictions,
       legacy_review and recorded_only limits. Adjudicate with reconcile.

Provider (keys never printed; see rionext ? provider):

  rionext provider list|show|add|set|key|rm|model|test|slots|ui

Web UI (full workbench; campaigns run inside the ui process):

  rionext ui [--port 7780]

Contest (multi-slot auto competition runner; see rionext ? contest):

  rionext contest run --mode test|official --token-file ./token.txt [--slots 4]
  rionext contest status|stop
  rionext contest reset <question_id> --token-file ./token.txt

Kali (see rionext ? kali):

  rionext health
  rionext kali status|pull|build|protect|smoke

Flags on run/start:

  --workers N                parallel Execute workers per campaign (1-8; CLI auto-matches host limit unless explicitly set)
  --bootstrap / --no-bootstrap
                             run/create: skip cycle-0 Decide when a ready bootstrap/seed step exists
  --concurrent-decide / --no-concurrent-decide
                             run/create: allow Decide to re-plan concurrently with running Execute workers
  --progress-ms 300000       0 turns the 5 min progress log off
  --max-cycles 1000          controller cycles, not model calls
  --max-execute-turns 72     one Execute fragment defaults to 72 model turns
  --max-tool-calls 144       and 144 tool calls
  --finalization             Execute Finalize is on by default
  --no-finalization          or RIONEXT_FINALIZATION=0 turns it off
  --finalization or RIONEXT_FINALIZATION=1 still force it on
  --json

Budget defaults: 3000 calls, 120_000_000 tokens, 1000 controller cycles.
Flag claims stop at awaiting_verify until rionext accept.
More detail: docs/ops.md
`;
