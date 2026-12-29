#!/usr/bin/env node
import {parse,format} from './args.js';
import {PromptCancelledError} from './auth.js';
import {main} from './main.js';

const argv = process.argv.slice(2);
try {
  const input = parse(argv);
  process.stdout.write(format(await main(input),input.flag('json'))+'\n');
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unexpected CLI error';
  process.stderr.write('tg: '+message+'\n');
  process.exitCode = error instanceof PromptCancelledError ? 130 : 1;
}
