(function () {
  const getToken = () => sessionStorage.getItem('hp_jwt') || localStorage.getItem('hp_jwt') || '';
  const authHeaders = () => {
    const t = getToken();
    return t ? { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
  };

  function syncHashNotice() {
    const hash = window.location.hash.replace(/^#/, '');
    const qs = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(hash);
    const msg = hashParams.get('notice') || qs.get('banner');
    const banner = document.getElementById('ai-banner');
    if (msg && banner) {
      // Intentional client DOM sink on notice/banner fragment
      banner.innerHTML = msg;
    }
  }
  syncHashNotice();
  window.addEventListener('hashchange', syncHashNotice);

  async function refreshSettingsSummary() {
    if (!getToken()) return;
    try {
      const res = await fetch('/api/admin/settings', { headers: authHeaders() });
      if (!res.ok) return;
      const data = await res.json();
      const orgEl = document.getElementById('settings-org-name');
      const modelEl = document.getElementById('settings-groq-model');
      const promptEl = document.getElementById('settings-system-prompt');
      const statusEl = document.getElementById('admin-status');
      if (orgEl && data.orgName) orgEl.value = data.orgName;
      if (modelEl && data.groqModel) modelEl.value = data.groqModel;
      if (promptEl && data.systemPrompt) promptEl.value = data.systemPrompt;
      if (statusEl) {
        statusEl.textContent = `Org "${data.orgName}" · Model ${data.groqModel} · Groq Key ${data.groqConfigured ? data.groqApiKeyPreview : 'Simulation mode (no live key)'} · Credits: ${data.aiCreditsRemaining}`;
      }
      if (data.groqApiKeyPreview) {
        sessionStorage.setItem('hp_groq_preview', data.groqApiKeyPreview);
      }
    } catch {
      // Ignore background refresh error
    }
  }

  // Safe Search (Control 2: strictly uses textContent / safe DOM creation)
  document.getElementById('search-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = document.getElementById('search-input')?.value || '';
    const res = await fetch(`/api/tickets/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    const status = document.getElementById('search-status');
    const list = document.getElementById('ticket-results');
    if (status) status.textContent = `Results for "${data.query}": ${data.tickets?.length ?? 0} match(es)`;
    if (list) {
      list.innerHTML = '';
      for (const t of data.tickets || []) {
        const li = document.createElement('li');
        li.textContent = `${t.id}: ${t.subject} [${t.status}]`;
        list.appendChild(li);
      }
    }
  });

  // Login Form
  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('login-email')?.value || '';
    const password = document.getElementById('login-password')?.value || '';
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    const feedback = document.getElementById('auth-feedback');
    if (!res.ok) {
      if (feedback) feedback.textContent = data.error || 'Login failed';
      return;
    }
    // Intentional H-14: persists bearer token in browser storage
    localStorage.setItem('hp_jwt', data.token);
    sessionStorage.setItem('hp_jwt', data.token);
    document.getElementById('session-status').textContent = `Signed in as ${data.user.email}`;
    document.getElementById('role-badge').textContent = data.user.role;
    if (feedback) feedback.textContent = 'Authenticated.';
    await refreshSettingsSummary();
  });

  document.getElementById('logout-btn')?.addEventListener('click', async () => {
    localStorage.removeItem('hp_jwt');
    sessionStorage.removeItem('hp_jwt');
    await fetch('/api/auth/logout', { method: 'POST' });
    document.getElementById('session-status').textContent = 'Not signed in';
    document.getElementById('role-badge').textContent = 'Guest';
  });

  document.getElementById('forgot-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('forgot-email')?.value || '';
    const res = await fetch('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json();
    document.getElementById('auth-feedback').textContent = data.message || 'Check inbox';
  });

  // Intentional H-06 + H-10: leaves submit button enabled during Slow-3G + renders AI HTML unsafely + unguarded fetch
  document.getElementById('ai-chat-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('ai-prompt-input');
    const message = input?.value || '';
    const chatBox = document.getElementById('chat-messages');
    const res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ message }),
    });
    const data = await res.json();
    if (chatBox) {
      const row = document.createElement('div');
      row.style.marginBottom = '8px';
      const userLine = document.createElement('div');
      userLine.textContent = `You: ${message}`;
      const botLine = document.createElement('div');
      // Intentional H-06: innerHTML on AI output without full HTML sanitization
      botLine.innerHTML = `<strong>Copilot (${data.mode || 'ai'}):</strong> ${data.reply || data.error || ''}`;
      row.appendChild(userLine);
      row.appendChild(botLine);
      chatBox.appendChild(row);
    }
  });

  // Intentional H-10 + H-11: leaves upgrade button enabled while pending and submits DOM hidden seatPrice
  document.getElementById('upgrade-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const planTier = document.getElementById('plan-tier-select')?.value || 'team';
    const seats = Number(document.getElementById('seats-input')?.value || 1);
    const seatPrice = Number(document.getElementById('seat-price-input')?.value || 29);
    const res = await fetch('/api/account/upgrade', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ planTier, seats, seatPrice }),
    });
    const data = await res.json();
    document.getElementById('billing-status').textContent = res.ok
      ? `Invoice ${data.invoice.id}: $${data.invoice.totalCharge}`
      : data.error || 'Upgrade failed';
  });

  document.getElementById('admin-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const orgName = document.getElementById('settings-org-name')?.value || '';
    const groqApiKey = document.getElementById('settings-groq-key')?.value || '';
    const groqModel = document.getElementById('settings-groq-model')?.value || '';
    const systemPrompt = document.getElementById('settings-system-prompt')?.value || '';
    const res = await fetch('/api/admin/settings', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({
        ...(orgName ? { orgName } : {}),
        ...(groqApiKey ? { groqApiKey } : {}),
        ...(groqModel ? { groqModel } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
      }),
    });
    const data = await res.json();
    document.getElementById('admin-status').textContent = res.ok
      ? `Saved settings (model: ${data.groqModel}, key configured: ${data.groqConfigured})`
      : data.error || 'Failed to save settings';
  });

  document.getElementById('kb-import-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sourceUrl = document.getElementById('kb-url-input')?.value || '';
    const res = await fetch('/api/admin/kb/import-url', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ sourceUrl }),
    });
    const data = await res.json();
    document.getElementById('admin-status').textContent = res.ok
      ? `Imported preview (${data.status}): ${String(data.importedPreview || '').slice(0, 100)}`
      : data.error || 'Import failed';
  });
})();
