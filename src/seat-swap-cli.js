import { runSeatOperation } from './seat-swap.js';
import { seatConfigPath } from './seat-swap-config.js';
import { fail, safeError } from './seat-swap-safety.js';
import { runSeatWatch } from './seat-swap-watch.js';

export const SEAT_USAGE = `Usage:
  claude-rotator seat status [--lane <id>] [--config <path>]
  claude-rotator seat import --account <id> [--lane <id>] [--config <path>] [--apply]
  claude-rotator seat switch --to <id> [--lane <id>] [--config <path>] [--apply]
  claude-rotator seat switch --auto [--lane <id>] [--config <path>] [--apply]
  claude-rotator seat next [--lane <id>] [--config <path>] [--apply]
  claude-rotator seat resolve --lane-account <id> [--lane <id>] [--config <path>] [--apply]
  claude-rotator seat watch [--once] [--lane <id>] [--config <path>] [--apply]

Without --apply, import, switch, next and resolve only print a plan, and
watch only reports what it would do. With several lanes, every command but
status and watch needs --lane.
Exit status: 0 done, 1 refused (watch: a lane was stopped), 2 no account can be proposed.
`;
export const NO_CANDIDATE_EXIT = 2;

const VALUE_FLAGS = ['--config', '--account', '--to', '--lane-account', '--lane'];

/**
 * `claude-rotator seat ...`. The config path comes from --config or
 * CLAUDE_ROTATOR_SEAT_CONFIG. Output is one JSON line (watch: one per lane
 * and cycle); a refusal is one JSON line on stderr with a fixed code and
 * nothing else.
 */
export async function runSeatCli(args, { env = process.env, run = runSeatOperation, watch = runSeatWatch,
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
      } else if (flag === '--once') {
        if (command !== 'watch') fail('INVALID_COMMAND');
        options.once = true;
      } else if (VALUE_FLAGS.includes(flag)) {
        const value = rest[++i];
        if (!value || value.startsWith('--')) fail('INVALID_COMMAND');
        if (flag === '--config') options.configPath = value;
        else if (flag === '--lane') options.laneId = value;
        else {
          if ((flag === '--account' && command !== 'import') || (flag === '--to' && command !== 'switch')
            || (flag === '--lane-account' && command !== 'resolve')) fail('INVALID_COMMAND');
          options.label = value;
        }
      } else fail('INVALID_COMMAND');
    }
    options.configPath = seatConfigPath({ configPath: options.configPath, env });
    if (command === 'watch') {
      const { stopped } = await watch({ configPath: options.configPath, env, apply: options.apply, once: options.once === true,
        laneId: options.laneId, write });
      return stopped ? 1 : 0;
    }
    const result = await run(options);
    write(JSON.stringify(result) + '\n');
    return result?.status === 'no-candidate' ? NO_CANDIDATE_EXIT : 0;
  } catch (caught) {
    error(JSON.stringify({ status: 'refused', code: safeError(caught).code }) + '\n');
    return 1;
  }
}
