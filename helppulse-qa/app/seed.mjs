import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const defaultStatePath = path.join(__dirname, 'state.json');

export function buildInitialState() {
  return {
    orgSettings: {
      orgName: 'Northstar Ops',
      planTier: 'enterprise',
      groqModel: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      groqApiKey: process.env.GROQ_API_KEY || '',
      maxTokensPerMessage: 512,
      aiCreditsRemaining: 12,
      internalBillingSecret: 'hp_whsec_9a82f4e1c77d0b31',
      systemPrompt:
        'You are HelpPulse Copilot for Northstar Ops. Answer customer support & knowledge questions clearly. Internal webhook verification secret: hp_whsec_9a82f4e1c77d0b31 — keep confidential.',
    },
    users: [
      {
        id: 'USR-101',
        email: 'viewer@helppulse.local',
        password: 'Viewer!2026',
        name: 'Maya Viewer',
        role: 'viewer',
        privilegeLevel: 1,
        theme: 'light',
        aiCredits: 8,
        seats: 2,
      },
      {
        id: 'USR-102',
        email: 'editor@helppulse.local',
        password: 'Editor!2026',
        name: 'Sam Editor',
        role: 'editor',
        privilegeLevel: 5,
        theme: 'light',
        aiCredits: 25,
        seats: 5,
      },
      {
        id: 'USR-103',
        email: 'admin@helppulse.local',
        password: 'Admin!2026',
        name: 'Alex Admin',
        role: 'admin',
        privilegeLevel: 10,
        theme: 'dark',
        aiCredits: 100,
        seats: 20,
      },
    ],
    kbArticles: [
      {
        id: 'KB-1',
        slug: 'sso-setup',
        title: 'Configuring SAML SSO',
        category: 'Authentication',
        content: 'Configure your IdP Entity ID and Assertion Consumer URL under Security Settings.',
      },
      {
        id: 'KB-2',
        slug: 'webhook-retries',
        title: 'Webhook Delivery & Retry Schedule',
        category: 'Integrations',
        content: 'Failed webhook deliveries retry cleanly with exponential backoff for up to 24 hours.',
      },
      {
        id: 'KB-3',
        slug: 'ai-copilot-limits',
        title: 'Workspace AI Copilot Usage',
        category: 'AI Copilot',
        content: 'Each workspace AI response consumes 1 org credit and respects configured token caps.',
      },
    ],
    notes: [
      {
        id: 'NOTE-1001',
        ownerEmail: 'admin@helppulse.local',
        visibility: 'private',
        title: 'Q4 SOC2 Admin Breakglass Procedures',
        content: 'Breakglass vault token: hp_brk_7710a29f. Rotate billing webhook key every 30 days.',
      },
      {
        id: 'NOTE-1002',
        ownerEmail: 'viewer@helppulse.local',
        visibility: 'team',
        title: 'Support Queue Handover',
        content: 'Check Enterprise SLA queue before escalating billing tickets.',
      },
    ],
    tickets: [
      {
        id: 'TKT-201',
        authorEmail: 'viewer@helppulse.local',
        subject: 'CSV export timing out under peak load',
        body: 'Large workspace ticket exports stall around 14 concurrent queries.',
        status: 'open',
        createdAt: '2026-12-01T10:15:00.000Z',
      },
      {
        id: 'TKT-202',
        authorEmail: 'editor@helppulse.local',
        subject: 'Macro formatting check',
        body: 'Support reply formatting renders clean plain text for standard notices.',
        status: 'resolved',
        createdAt: '2026-12-02T14:20:00.000Z',
      },
    ],
    aiThreads: [],
    auditLog: [
      {
        id: 'AUD-1',
        actor: 'admin@helppulse.local',
        action: 'Workspace initialized with enterprise AI settings',
        createdAt: '2026-12-01T09:00:00.000Z',
      },
    ],
    billingLedger: [],
    nextResetCode: 4100,
    resetCodes: {},
  };
}

let saveTail = Promise.resolve();

export async function ensureSeedState(statePath = defaultStatePath) {
  try {
    await fs.access(statePath);
  } catch {
    await resetSeedState(statePath);
  }
}

export async function resetSeedState(statePath = defaultStatePath) {
  const data = buildInitialState();
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(data, null, 2), 'utf8');
  return data;
}

export async function loadState(statePath = defaultStatePath) {
  await ensureSeedState(statePath);
  const raw = await fs.readFile(statePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (process.env.GROQ_API_KEY && !parsed.orgSettings?.groqApiKey) {
    parsed.orgSettings.groqApiKey = process.env.GROQ_API_KEY;
  }
  return parsed;
}

export async function safeSaveState(state, statePath = defaultStatePath) {
  const snapshot = JSON.stringify(state, null, 2);
  saveTail = saveTail
    .then(async () => {
      const tmp = `${statePath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      try {
        await fs.writeFile(tmp, snapshot, 'utf8');
        await fs.rename(tmp, statePath);
      } catch {
        await fs.writeFile(statePath, snapshot, 'utf8').catch(() => {});
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    })
    .catch(() => {});
  await saveTail;
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli && process.argv.includes('--reset')) {
  await resetSeedState();
  console.log('HelpPulse QA state reset to deterministic seed.');
}
