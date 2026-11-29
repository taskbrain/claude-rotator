import { runSeatOperation } from './seat-swap.js';
import { seatConfigPath } from './seat-swap-config.js';
import { fail, safeError } from './seat-swap-safety.js';

export const SEAT_USAGE = `Usage:
  claude-rotator seat status [--config <path>]
  claude-rotator seat import --account <id> [--config <path>] [--apply]
  claude-rotator seat switch --to <id> [--config <path>] [--apply]
  claude-rotator seat switch --auto [--config <path>] [--apply]
  claude-rotator seat next [--config <path>] [--apply]
  claude-rotator seat resolve --lane-account <id> [--config <path>] [--apply]

Without --apply, import, switch, next and resolve only print a plan.
Exit status: 0 done, 1 refused, 2 no account can be proposed.
`;
export const NO_CANDIDATE_EXIT = 2;

/**
 * `claude-rotator seat ...`. The config path comes from --config or
 * CLAUDE_ROTATOR_SEAT_CONFIG. Output is one JSON line; a refusal is one JSON
 * line on stderr with a fixed code and nothing else.
 */
export async function runSeatCli(args, { env = process.env, run = runSeatOperation,
  write = value => process.stdout.write(value), error = value => process.stderr.write(value) } = {}) {
  if (args.length === 0 || ['help', '--help', '-h'].includes(args[0])) {
    write(SEAT_USAGE);
    return args.length === 0 ? 1 : 0;
  }
  try {
    const [command, ...rest] = args;
    const options = { command, env, apply: false };
    const seen = new Set();
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i];
      if (seen.has(flag)) fail('INVALID_COMMAND');
      seen.add(flag);
      if (flag === '--apply') options.apply = true;
      else if (flag === '--auto') {
        if (command !== 'switch') fail('INVALID_COMMAND');
        options.auto = true;
      } else if (['--config', '--account', '--to', '--lane-account'].includes(flag)) {
        const value = rest[++i];
        if (!value || value.startsWith('--')) fail('INVALID_COMMAND');
        if (flag === '--config') options.configPath = value;
        else {
          if ((flag === '--account' && command !== 'import') || (flag === '--to' && command !== 'switch')
            || (flag === '--lane-account' && command !== 'resolve')) fail('INVALID_COMMAND');
          options.label = value;
        }
      } else fail('INVALID_COMMAND');
    }
    options.configPath = seatConfigPath({ configPath: options.configPath, env });
    const result = await run(options);
    write(JSON.stringify(result) + '\n');
    return result?.status === 'no-candidate' ? NO_CANDIDATE_EXIT : 0;
  } catch (caught) {
    error(JSON.stringify({ status: 'refused', code: safeError(caught).code }) + '\n');
    return 1;
  }
}
