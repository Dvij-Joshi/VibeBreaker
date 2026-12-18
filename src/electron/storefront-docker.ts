import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { app, dialog } from 'electron';

const exec = promisify(execFile);
let message = 'Checking Docker…';
let pending: Promise<void> | undefined;
let prompted = false;
export let storefrontPort = 4179;
export const toxiproxyPort = 8474;
export const locustPort = 4181;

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
      ['idle', 'running', 'failed', 'passed'].includes(state.phase) &&
      state.capabilities?.lighthouse === true;
  } catch {
    return false;
  }
}

async function locustAvailable(port = locustPort): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok && data?.locust);
  } catch {
    return false;
  }
}

async function toxiproxyAvailable(port = toxiproxyPort): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function simulationStatus(): Promise<{
  browserReady: boolean;
  locustReady: boolean;
  toxiproxyReady: boolean;
  setupMessage: string;
  busy: boolean;
}> {
  const [browserReady, locustReady, toxiproxyReady] = await Promise.all([
    available(storefrontPort),
    locustAvailable(locustPort),
    toxiproxyAvailable(toxiproxyPort),
  ]);
  return {
    browserReady,
    locustReady,
    toxiproxyReady,
    setupMessage: message,
    busy: Boolean(pending),
  };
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
  if ((await available(4179)) && (await locustAvailable()) && (await toxiproxyAvailable())) {
    storefrontPort = 4179;
    message = 'Container stack connected (Chromium, Locust, Toxiproxy).';
    return;
  }
  try {
    await exec(docker, ['info', '--format', '{{.ServerVersion}}'], { windowsHide: true, timeout: 12000 });
  } catch {
    message = 'Docker is installed, but its engine is unavailable. Start Docker Desktop and retry.';
    return;
  }
  message = 'Starting Chromium, Locust, and Toxiproxy containers (first pull/build may take a few minutes)…';
  const cwd = app.isPackaged ? path.join(process.resourcesPath, 'storefront') : app.getAppPath();
  await exec(docker, ['compose', '-p', 'vibebreaker-browser', '-f', 'compose.yaml', 'up', '-d', '--build'],
    { cwd, windowsHide: true, timeout: 900000, maxBuffer: 8 * 1024 * 1024 });
  storefrontPort = 4179;
  for (let attempt = 0; attempt < 60; attempt++) {
    const [okBrowser, okLocust, okToxi] = await Promise.all([
      available(storefrontPort),
      locustAvailable(),
      toxiproxyAvailable(),
    ]);
    if (okBrowser && okLocust && okToxi) {
      message = 'Container stack connected (Chromium, Locust, Toxiproxy).';
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (await available(storefrontPort)) {
    message = 'Chromium connected (simulation sidecars initializing).';
    return;
  }
  message = 'The containers started, but services did not become ready. Check Docker Desktop and retry.';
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

export async function ensureSimulationReady(signal?: AbortSignal): Promise<{
  browserUrl: string;
  locustUrl: string;
  toxiproxyUrl: string;
}> {
  const [hasBrowser, hasLocust, hasToxi] = await Promise.all([
    available(4179),
    locustAvailable(),
    toxiproxyAvailable(),
  ]);
  if (hasBrowser && hasLocust && hasToxi) {
    return {
      browserUrl: 'http://127.0.0.1:4179',
      locustUrl: `http://127.0.0.1:${locustPort}`,
      toxiproxyUrl: `http://127.0.0.1:${toxiproxyPort}`,
    };
  }
  if (signal?.aborted) {
    throw new Error('Cancelled waiting for simulation containers.');
  }
  const setupPromise = connectStorefront();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error('Cancelled waiting for simulation containers.'));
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
  const [okBrowser, okLocust, okToxi] = await Promise.all([
    available(4179),
    locustAvailable(),
    toxiproxyAvailable(),
  ]);
  if (okLocust && okToxi && okBrowser) {
    return {
      browserUrl: 'http://127.0.0.1:4179',
      locustUrl: `http://127.0.0.1:${locustPort}`,
      toxiproxyUrl: `http://127.0.0.1:${toxiproxyPort}`,
    };
  }
  throw new Error(
    message ||
      `Simulation containers unavailable (browser=${okBrowser}, locust=${okLocust}, toxiproxy=${okToxi}).`
  );
}

export const storefrontSetup = () => ({ message, busy: Boolean(pending) });
