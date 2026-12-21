import { spawn } from 'node:child_process';

const pins = {
  tts: '862e58717ac5bc9373e6dd9b2f7b6172d6d095bf',
  yomi: '1411ef4a15374c33605bfeb0561f45c3e50770c6',
  asr: '9c6bbd68d7e10907b487d06d77848f8859dcd9af',
  llm: '8c7a2cefc0e56870bff071f42400f4485e8144f6',
};
const [family, ...args] = process.argv.slice(2);
const extras = [];
while (args[0]?.startsWith('--extra=')) {
  const extra = args.shift().slice('--extra='.length);
  if (!['data', 'modal'].includes(extra)) throw new Error('Supported extras are data and modal.');
  extras.push(extra);
}
if (!(family in pins))
  throw new Error('Usage: npm run upstream -- tts|yomi|asr|llm <upstream CLI arguments>');
const packages = [family, ...(family === 'tts' ? ['yomi'] : [])];
const options = packages.flatMap((name) => [
  '--with',
  `chibi-${name}${name === family && extras.length ? `[${extras.join(',')}]` : ''} @ git+https://github.com/simulacra-inc/chibi-${name}.git@${pins[name]}`,
]);
const child = spawn(
  'uv',
  ['run', '--no-project', ...options, `chibi-${family}`, ...(args.length ? args : ['--help'])],
  { stdio: 'inherit' },
);
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
