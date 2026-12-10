import { spawn, execSync } from 'node:child_process';
import path from 'node:path';
import electronPath from 'electron';

const root = path.resolve(import.meta.dirname, '..');
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const isProd = process.argv.includes('--prod');

const launchEnv = { ...process.env };
delete launchEnv.ELECTRON_RUN_AS_NODE;

if (isProd) {
  const proc = spawn(String(electronPath), ['.'], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
    env: launchEnv,
  });
  proc.on('exit', (code) => process.exit(code ?? 0));
} else {
  execSync('npm run build:electron', { cwd: root, stdio: 'inherit', shell: true });
  const vite = spawn(npxCmd, ['vite'], { cwd: root, stdio: 'inherit', shell: true });

  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch('http://localhost:5173');
      if (res.ok) break;
    } catch {
      // poll until Vite is listening
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  const electronProc = spawn(String(electronPath), ['.'], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
    env: { ...launchEnv, VITE_DEV_SERVER_URL: 'http://localhost:5173' },
  });

  electronProc.on('exit', (code) => {
    vite.kill();
    process.exit(code ?? 0);
  });
}
