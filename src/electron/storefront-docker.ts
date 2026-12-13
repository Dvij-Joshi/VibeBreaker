import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { app, dialog } from 'electron';

const exec = promisify(execFile);
let message = 'Checking Docker…';
let pending: Promise<void> | undefined;
let prompted = false;
export let storefrontPort = 4179;

async function findDocker() {
  const candidates = ['docker'];
  if (process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (!root) continue;
      for (const location of ['Docker/Docker', 'DockerDesktop', 'Programs/DockerDesktop']) {
        candidates.push(path.join(root, location, 'resources/bin/docker.exe'));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      await exec(candidate, ['--version'], { windowsHide: true, timeout: 5000 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

async function available(port: number) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/check`, {
      redirect: 'error', signal: AbortSignal.timeout(1200)
    });
    const state = await response.json();
    return response.ok && typeof state.step === 'string' &&
      ['idle', 'running', 'failed', 'passed'].includes(state.phase);
  } catch {
    return false;
  }
}

async function connect() {
  message = 'Checking Docker…';
  const docker = await findDocker();
  if (!docker) {
    message = 'Docker was not found. Install Docker Desktop, start it, then retry.';
    if (!prompted) {
      prompted = true;
      void dialog.showMessageBox({ type: 'warning', title: 'Docker is required',
        message: 'The browser project needs Docker to run.', detail: message });
    }
    return;
  }
  if (await available(4179)) {
    storefrontPort = 4179;
    message = 'Container connected.';
    return;
  }
  try {
    await exec(docker, ['info', '--format', '{{.ServerVersion}}'], { windowsHide: true, timeout: 12000 });
  } catch {
    message = 'Docker is installed, but its engine is unavailable. Start Docker Desktop and retry.';
    return;
  }
  message = 'Starting headless Chromium container (first build may take several minutes)…';
  const cwd = app.isPackaged ? path.join(process.resourcesPath, 'storefront') : app.getAppPath();
  await exec(docker, ['compose', '-p', 'vibebreaker-browser', '-f', 'compose.yaml', 'up', '-d', '--build'],
    { cwd, windowsHide: true, timeout: 900000, maxBuffer: 8 * 1024 * 1024 });
  storefrontPort = 4179;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await available(storefrontPort)) {
      message = 'Container connected.';
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  message = 'The container started, but Chromium did not become ready. Check Docker Desktop and retry.';
}

export function connectStorefront() {
  pending ??= connect().catch((error: Error) => {
    const lastLine = error.message.trim().split(/\r?\n/).pop();
    message = 'Docker setup failed. ' + (lastLine || 'Check Docker Desktop and retry.');
  }).finally(() => { pending = undefined; });
  return pending;
}

export async function ensureBrowserRunnerReady(signal?: AbortSignal): Promise<string> {
  if (await available(4179)) {
    storefrontPort = 4179;
    return 'http://127.0.0.1:4179';
  }
  if (signal?.aborted) {
    throw new Error('Cancelled waiting for browser container.');
  }
  const setupPromise = connectStorefront();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error('Cancelled waiting for browser container.'));
    signal?.addEventListener('abort', onAbort, { once: true });
    setupPromise.then(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
  if (await available(4179)) {
    storefrontPort = 4179;
    return 'http://127.0.0.1:4179';
  }
  throw new Error(message || 'Docker browser container on port 4179 is unavailable.');
}

export const storefrontSetup = () => ({ message, busy: Boolean(pending) });
