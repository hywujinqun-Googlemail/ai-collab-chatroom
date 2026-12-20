import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function runningPrograms() {
  try {
    const { stdout } = await exec('/bin/ps', ['-axww', '-o', 'comm='], { timeout: 4000, maxBuffer: 1024 * 1024 });
    return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

export function matchingPrograms(hints, programs) {
  const names = new Set(programs.map(value => basename(value.trim()).toLowerCase().replace(/\.app$/, '')));
  return new Set(Object.entries(hints).filter(([, hint]) =>
    names.has(basename(hint).toLowerCase().replace(/\.app$/, '')),
  ).map(([member]) => member));
}
