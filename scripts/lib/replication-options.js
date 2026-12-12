import { parseArgs } from 'node:util';

export function replicationOptions(args, extra = {}) {
  let parsed;
  try {
    const connectionOptions = Object.fromEntries(
      ['source-url', 'target-url', 'source-schema', 'target-schema', 'source-id'].map(name => [name, { type: 'string' }]));
    parsed = parseArgs({ args, tokens: true, options: { ...connectionOptions, ...extra, help: { type: 'boolean' } } });
  } catch {
    // A positional argument may contain a mistyped DSN. Keep values out of errors.
    throw new Error('invalid replication options; use --help');
  }
  const { values, tokens } = parsed;
  const supplied = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(supplied).size !== supplied.length) throw new Error('duplicate replication option');
  if (!args.length || values.help) return null;
  if (!values['source-url'] || !values['target-url']) throw new Error('--source-url and --target-url are required');
  return values;
}

export function boundedReplicationInteger(value, name, fallback, min, max) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) throw new Error(`--${name} must be a positive integer`);
  return Math.min(max, Math.max(min, number));
}
