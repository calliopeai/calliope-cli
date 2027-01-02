/**
 * Bridge allowing the `run_cli_command` tool to invoke safe, allowlisted
 * Calliope REPL slash commands on the user's behalf when they ask in free-form
 * language (e.g. "turn that last plan into a goal and skip step 4").
 *
 * Destructive or security-boundary commands (/exit, /quit, /clear, /reset,
 * /trust, /restore) are explicitly blocked.
 */

export const ALLOWED_ASSISTANT_SLASH_COMMANDS = [
  '/goal',
  '/bug',
  '/model',
  '/provider',
  '/mode',
  '/mcp',
  '/skills',
  '/config',
  '/compact',
  '/cost',
  '/status',
  '/sessions',
  '/diff',
  '/memory',
  '/help',
] as const;

export type AllowedAssistantSlashCommand = (typeof ALLOWED_ASSISTANT_SLASH_COMMANDS)[number];

const ALLOWED_SET = new Set<string>(ALLOWED_ASSISTANT_SLASH_COMMANDS);

export type CliCommandRunner = (command: string) => Promise<{ ok: boolean; output: string }>;

let activeRunner: CliCommandRunner | null = null;

export function registerCliCommandRunner(runner: CliCommandRunner | null): () => void {
  activeRunner = runner;
  return () => {
    if (activeRunner === runner) {
      activeRunner = null;
    }
  };
}

export function validateAssistantSlashCommand(raw: string):
  | { ok: true; command: string; name: AllowedAssistantSlashCommand }
  | { ok: false; error: string } {
  const command = raw.trim();
  if (!command) {
    return { ok: false, error: 'Command must be a non-empty slash command (e.g. `/goal --last`).' };
  }
  if (!command.startsWith('/')) {
    return { ok: false, error: `Slash commands must start with "/" (got ${JSON.stringify(command)}).` };
  }
  if (/[\r\n]/.test(command)) {
    return { ok: false, error: 'Slash command must be a single line.' };
  }
  const name = command.split(/\s+/, 1)[0]!.toLowerCase();
  if (!ALLOWED_SET.has(name)) {
    return {
      ok: false,
      error: `Command ${JSON.stringify(name)} cannot be invoked by the assistant. Allowed commands: ${ALLOWED_ASSISTANT_SLASH_COMMANDS.join(', ')}.`,
    };
  }
  return { ok: true, command, name: name as AllowedAssistantSlashCommand };
}

export async function runAssistantSlashCommand(raw: string): Promise<{ ok: boolean; output: string }> {
  const checked = validateAssistantSlashCommand(raw);
  if (!checked.ok) {
    return { ok: false, output: checked.error };
  }
  if (!activeRunner) {
    return {
      ok: false,
      output: `Interactive REPL command runner is not active in this session. The user can run \`${checked.command}\` directly in Calliope.`,
    };
  }
  return activeRunner(checked.command);
}
