/**
 * UI Module - Structured Help & Fuzzy Command Recovery (#580)
 *
 * Task-oriented information architecture for `/help [topic]` plus Levenshtein
 * fuzzy suggestions when a user mistypes a slash command.
 */

export const HELP_TOPICS = ['modes', 'agents', 'sessions', 'safety', 'shortcuts', 'all'] as const;
export type HelpTopic = (typeof HELP_TOPICS)[number];

const TOPIC_ALIASES: Record<string, HelpTopic> = {
  modes: 'modes',
  mode: 'modes',
  agents: 'agents',
  agent: 'agents',
  orchestrate: 'agents',
  fanout: 'agents',
  panel: 'agents',
  sessions: 'sessions',
  session: 'sessions',
  history: 'sessions',
  conversation: 'sessions',
  safety: 'safety',
  permissions: 'safety',
  security: 'safety',
  shortcuts: 'shortcuts',
  keys: 'shortcuts',
  keybindings: 'shortcuts',
  all: 'all',
};

const HELPFUL_REDIRECTS: Record<string, string> = {
  '/keys': '/help shortcuts',
  '/shortcuts': '/help shortcuts',
  '/keybindings': '/help shortcuts',
  '/fanout': '/agents fanout',
  '/work': '/mode work',
  '/plan': '/mode plan',
  '/confirm': '/mode work',
  '/models': '/model list',
  '/providers': '/provider list',
  '/costs': '/cost',
  '/history': '/sessions',
  '/checkpoint': '/restore',
};

function renderOverview(fleetEnabled: boolean): string {
  const lines = [
    'Everyday',
    '  /status                              Provider, model, tokens, mode, sandbox',
    '  /model [name|list]                   Switch model, or browse live models',
    '  /provider [name|list]                Switch provider, or list providers',
    '  /mode [plan|hybrid|work|auto-safe|auto]  Switch execution mode (Shift+Tab cycles)',
    '  /clear · /exit                       Clear conversation · Exit Calliope (/quit)',
    '',
    'Modes & Safety',
    '  /auto [on|safe|off]                  Toggle prompt-free auto or auto-safe mode',
    '  /permissions [off|critical|on|list|reset|revoke <id>]  Approvals & confirmations',
    '  /scope [add|remove <dir>]            Allowed workspace directories',
    '  /trust [add|remove|list]             Trusted project registry',
    '  /restore [<path> [index]]            List or restore git checkpoints',
    '',
    'Sessions & History',
    '  /new · /sessions · /resume [id]      Manage saved sessions',
    '  /undo · /rewind [list|conversation]  Undo turns or revert to git checkpoint',
    '  /branch [name] · /checkout · /diff   Branch, switch, and compare conversations',
    '  /compact [status] · /export · /import · /replay  Context & transcripts',
    '',
    'Agents & Orchestration',
    '  /goal <prompt> [--verify "<cmd>"]    Autonomous self-audited goal until complete',
    '  /agents fanout [--workers N] <goal>  Fan out N parallel subagents (1..32)',
    '  /orchestrate <goal>                  Plan, review, and run within a budget',
    '  /panel <m1, m2> -- <goal>            Multi-model panel with live discovery',
    '  /agents [tree|hud|stop|retry]        Inspect or control active agents & HUD',
    '  /run <plan> · /tasks [graph] · /improve · /loop  Task graphs & loops',
    '',
    'Workspace & Tools',
    '  /memory [init|add|show]              Project memory (CALLIOPE.md)',
    '  /brain · /kg                         Project knowledge graph',
    '  /mcp [add|remove|tools]              MCP servers',
    '  /skills [add|remove] · /tools [list|last]  Skills & retained tool output',
    '',
    'System',
    '  /config [set <key> <value>]          View or update settings',
    '  /doctor [providers] · /defaults · /once  Diagnostics & model overrides',
    '  /cost · /setup · /bug · /debug       Spend summary, setup, bug reports, debug logging',
  ];

  if (fleetEnabled) {
    lines.push('', 'Fleet', '  /fleet [message|disable]             Multi-agent fleet coordination');
  }

  lines.push(
    '',
    'Tips: @file attaches workspace files · Tab completes · Shift+Tab cycles modes',
    'Deep dive: /help <topic>  (modes · agents · sessions · safety · shortcuts · all)',
  );

  return lines.join('\n');
}

const TOPIC_SECTIONS: Record<Exclude<HelpTopic, 'all'>, string> = {
  modes: [
    'Execution Modes (cycle anytime with Shift+Tab)',
    '  auto        Execute directly without per-tool prompts (default)',
    '  auto-safe   Prompt only on critical-risk ops (force-push, history rewrite, rm -rf /)',
    '  work        Execute directly; confirm high- and critical-risk tools',
    '  hybrid      Plan complex work first, then execute with confirmations',
    '  plan        Inspect and propose a plan; read-only tools only',
    '',
    'Commands & CLI Flags',
    '  /mode [plan|hybrid|work|auto-safe|auto]  Switch active mode',
    '  /auto [on|safe|critical|off]             Shorthand for auto / auto-safe / confirm',
    '  /config set permissionMode <auto|auto-safe|confirm>  Persist default mode',
    '  CLI: --auto-safe (--confirm-critical) · --confirm (--no-auto) · --allow-critical',
    '  Env: CALLIOPE_PERMISSION_MODE=auto|auto-safe|confirm',
  ].join('\n'),

  safety: [
    'Safety, Permissions & Checkpoints',
    '  /permissions off|critical|on             Set confirmation tier',
    '  /permissions list|reset|revoke <id>      Inspect or revoke saved approvals',
    '  /scope [add|remove <dir>|details|reset]  Control writable workspace boundaries',
    '  /trust [add|remove|list]                 Manage trusted project settings',
    '  /restore [<path> [index]]                List or restore git checkpoints',
    '  /rewind [list|conversation]              Rewind turn and revert workspace files',
    '  /config set sandboxMode <auto|native|docker|off>  OS or Docker sandbox isolation',
  ].join('\n'),

  agents: [
    'Agents, Multi-Model Panels & Orchestration',
    '  /goal <prompt> [--verify "<cmd>"] [--max-rounds N] [--max-cost USD] [--max-time SEC]',
    '  /goal stop                           Cancel an active autonomous goal',
    '  /agents fanout [--workers 1..32] <goal>  Quick parallel subagent fan-out + HUD',
    '  /orchestrate fanout [--workers N] <goal> Alias for fan-out over orchestrate',
    '  /panel discover [query]                  Search live models across providers',
    '  /panel <m1, m2> -- <goal>                Stage a multi-model advisory panel',
    '',
    'Goal Orchestration',
    '  /orchestrate <goal> [--worker-provider P --worker-model M --attempts 1..4]',
    '  /orchestrate <goal> --supervise --isolation-image sha256:ID --principle robustness',
    '  /orchestrate status|proposal|replay|resume|cancel <id>',
    '  /orchestrate approve <id> <hash> · /orchestrate revise <id> <plan>',
    '',
    'Task Graphs & Live HUD',
    '  /run <plan> [--dry-run] · /run prepare|execute|resume|status|approve|cancel <id>',
    '  /run retry|accept <id> <task>',
    '  /agents hud agents|workflows|off         Switch compact live subagent HUD',
    '  /agents [tree] [run-id] · /agents stop|retry <agent> --run <id>',
    '  /agents spawn <children.json> --run <id> · /tasks [graph] [run-id]',
    '  /improve history|propose|run|rollback · /loop ["prompt"|stop]',
  ].join('\n'),

  sessions: [
    'Sessions, Branching & History',
    '  /new                                     Start a fresh session',
    '  /sessions                                List saved sessions',
    '  /resume [sessionId]                      Resume a saved session',
    '  /undo                                    Undo the last conversational change (up to 10)',
    '  /rewind [list|conversation]              Rewind last turn + revert git checkpoint',
    '  /branch [name]                           Branch conversation with current tool state',
    '  /checkout <id|name>                      Switch conversation (workspace files stay)',
    '  /diff <id|name>                          Compare another conversation with current',
    '  /replay [revision]                       Read recorded conversation read-only',
    '  /compact [status]                        Summarize context (status previews first)',
    '  /export [file.json|file.md] · /import <file.json>  Export or import transcripts',
  ].join('\n'),

  shortcuts: [
    'Keyboard Shortcuts',
    '  Enter                  Submit message (or queue while agent is running)',
    '  Alt/Ctrl+Enter         Insert newline (multiline prompt)',
    '  Shift+Tab              Cycle modes (plan -> hybrid -> work -> auto-safe -> auto)',
    '  Tab                    Complete slash command, @file mention, or path',
    '  ↑ / ↓                  Navigate prompt history (or edit queued messages)',
    '  Ctrl+A / Ctrl+E        Jump to start / end of line',
    '  Alt+Backspace / Ctrl+U Delete previous word / clear line',
    '  Esc                    Cancel current turn / close dialog',
    '  Ctrl+C (x2)            First press cancels; second press within 2s exits',
    '',
    'While Agent is Running',
    '  #message               Interrupt and send message immediately',
    '  Shift+Enter            Direct-send interrupt (where supported by terminal)',
    '  Ctrl+D                 Delete the queued message currently being edited',
    '',
    'File References',
    '  @filename              Fuzzy-search workspace files (Tab to complete)',
  ].join('\n'),
};

/** Format `/help` overview or a focused topic guide. */
export function formatHelp(
  rawTopic?: string,
  options: { fleetEnabled?: boolean } = {},
): string {
  const fleetEnabled = options.fleetEnabled === true;
  if (!rawTopic || !rawTopic.trim()) {
    return renderOverview(fleetEnabled);
  }

  const normalized = rawTopic.trim().toLowerCase();
  const topic = TOPIC_ALIASES[normalized];
  if (!topic) {
    return `Unknown help topic "${rawTopic}". Available topics: ${HELP_TOPICS.join(', ')}.`;
  }

  if (topic === 'all') {
    return [
      renderOverview(fleetEnabled),
      '',
      '────────────────────────────────────────────────────────────',
      '',
      TOPIC_SECTIONS.modes,
      '',
      TOPIC_SECTIONS.safety,
      '',
      TOPIC_SECTIONS.agents,
      '',
      TOPIC_SECTIONS.sessions,
      '',
      TOPIC_SECTIONS.shortcuts,
    ].join('\n');
  }

  return TOPIC_SECTIONS[topic];
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]!;
  }
  return prev[n]!;
}

/** Suggest closest valid slash commands for a typo or removed alias. */
export function suggestSimilarCommands(
  unknownCommand: string,
  candidates: readonly string[],
  maxSuggestions = 3,
): string[] {
  const query = unknownCommand.trim().toLowerCase();
  if (!query) return [];

  const redirect = HELPFUL_REDIRECTS[query];
  if (redirect) return [redirect];

  const qBody = query.startsWith('/') ? query.slice(1) : query;
  if (!qBody) return [];

  const maxDist = qBody.length <= 3 ? 1 : qBody.length <= 6 ? 2 : 3;
  const uniqueRoots = [...new Set(candidates.map(c => c.split(' ')[0]!.toLowerCase()))];

  const scored: Array<{ cmd: string; score: number }> = [];
  for (const cmd of uniqueRoots) {
    const body = cmd.startsWith('/') ? cmd.slice(1) : cmd;
    if (body === qBody) continue;
    const dist = levenshtein(qBody, body);
    const isPrefix = body.startsWith(qBody) || qBody.startsWith(body);
    const isSub = body.includes(qBody) || qBody.includes(body);
    if (dist <= maxDist || isPrefix || (qBody.length >= 3 && isSub)) {
      const score = dist * 10 - (isPrefix ? 6 : isSub ? 3 : 0);
      scored.push({ cmd, score });
    }
  }

  scored.sort((a, b) => a.score - b.score || a.cmd.localeCompare(b.cmd));
  return scored.slice(0, maxSuggestions).map(s => s.cmd);
}
