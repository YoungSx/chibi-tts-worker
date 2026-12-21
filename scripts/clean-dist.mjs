import { rm } from 'node:fs/promises';
await Promise.all(['dist', 'dist-asr', 'dist-llm'].map((name) => rm(new URL(`../${name}/`, import.meta.url), { recursive: true, force: true })));
