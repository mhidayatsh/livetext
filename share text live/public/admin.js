document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('admin-root');
  if (!root) return;

  const perms = {
    csrf: root.dataset.csrf || '',
    canBroadcast: root.dataset.canBroadcast === '1',
    canPause: root.dataset.canPause === '1',
    canClear: root.dataset.canClear === '1',
    canDelete: root.dataset.canDelete === '1',
    canEnter: root.dataset.canEnter === '1',
    canResolve: root.dataset.canResolve === '1'
  };

  let activeFilter = 'all';
  let activeSort = 'users';
  let searchQuery = '';
  let latestRooms = readInitialRoomsFromDom();
  let paused = false;
  let countdown = 15;
  let syncInFlight = false;

  // Helpers (XSS-safe: always build DOM nodes with textContent)
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k.startsWith('data-')) node.setAttribute(k, String(v));
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child !== null && child !== undefined && child !== false) {
          node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
        }
      }
    }
    return node;
  }

  function svgIcon(paths, size = 13) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const shape = document.createElementNS('http://www.w3.org/2000/svg', def.tag);
      for (const [k, v] of Object.entries(def.attrs)) shape.setAttribute(k, v);
      svg.appendChild(shape);
    }
    return svg;
  }

  const COPY_ICON = () => svgIcon([
    { tag: 'rect', attrs: { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' } },
    { tag: 'path', attrs: { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' } }
  ]);
  const CHECK_ICON = () => svgIcon([{ tag: 'polyline', attrs: { points: '20 6 9 17 4 12' } }]);

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  }

  function timeAgo(ts) {
    if (!ts) return '—';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function displayRoomId(id) {
    const s = String(id || '');
    return s.length > 22 ? `${s.slice(0, 12)}…${s.slice(-6)}` : s;
  }

  function formatUptime(sec) {
    const u = Math.max(0, Number(sec) || 0);
    const d = Math.floor(u / 86400);
    const h = Math.floor((u % 86400) / 3600);
    const m = Math.floor((u % 3600) / 60);
    return d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`;
  }

  function setText(id, value) {
    const node = document.getElementById(id);
    if (node) node.textContent = String(value);
  }

  function readInitialRoomsFromDom() {
    const tbody = document.getElementById('rooms-tbody');
    if (!tbody) return [];
    const list = [];
    for (const tr of tbody.querySelectorAll('tr[data-room-id]')) {
      list.push({
        id: tr.getAttribute('data-room-id') || '',
        isPrivate: tr.getAttribute('data-room-type') === 'private',
        userCount: Number(tr.getAttribute('data-users')) || 0,
        msgCount: Number(tr.getAttribute('data-messages')) || 0,
        fileCount: Number(tr.getAttribute('data-files')) || 0,
        totalBytes: Number(tr.getAttribute('data-bytes')) || 0,
        createdAt: Number(tr.getAttribute('data-created')) || 0,
        lastActiveAt: Number(tr.getAttribute('data-active')) || 0,
        sharingPausedUntil: tr.getAttribute('data-paused') === '1' ? Date.now() + 600000 : 0
      });
    }
    return list;
  }

  function buildActionForm(action, fields, label, btnClass, confirmMsg) {
    const children = [
      el('input', { type: 'hidden', name: 'csrf', value: perms.csrf }),
      el('input', { type: 'hidden', name: 'action', value: action })
    ];
    for (const [k, v] of Object.entries(fields)) {
      children.push(el('input', { type: 'hidden', name: k, value: v }));
    }
    children.push(el('button', {
      type: 'submit',
      className: `btn-table-action ${btnClass}`,
      'data-confirm': confirmMsg,
      text: label
    }));
    return el('form', { method: 'POST', action: '/admin/action', className: 'inline-form' }, children);
  }

  function renderRoomsTable(rooms) {
    const tbody = document.getElementById('rooms-tbody');
    if (!tbody) return;
    if (tbody.contains(document.activeElement)) return;

    const now = Date.now();
    const filtered = rooms.filter((r) => {
      if (activeFilter === 'public' && r.isPrivate) return false;
      if (activeFilter === 'private' && !r.isPrivate) return false;
      if (activeFilter === 'idle' && r.userCount > 0) return false;
      if (!searchQuery) return true;
      const hay = `${r.id} ${r.isPrivate ? 'private' : 'public'} ${r.userCount > 0 ? 'online' : 'idle'} ${r.sharingPausedUntil > now ? 'paused' : ''}`.toLowerCase();
      return hay.includes(searchQuery);
    });

    filtered.sort((a, b) => {
      if (activeSort === 'active') return (b.lastActiveAt - a.lastActiveAt) || (b.userCount - a.userCount);
      if (activeSort === 'messages') return (b.msgCount - a.msgCount) || (b.userCount - a.userCount);
      if (activeSort === 'bytes') return (b.totalBytes - a.totalBytes) || (b.msgCount - a.msgCount);
      if (activeSort === 'created') return (b.createdAt - a.createdAt) || a.id.localeCompare(b.id);
      return (b.userCount - a.userCount) || (b.lastActiveAt - a.lastActiveAt) || a.id.localeCompare(b.id);
    });

    const frag = document.createDocumentFragment();
    if (filtered.length === 0) {
      const msg = rooms.length === 0 ? 'No active rooms right now.' : 'No rooms match the current filter.';
      frag.appendChild(el('tr', null, el('td', { colspan: '6', className: 'empty-cell', text: msg })));
    } else {
      for (const r of filtered) {
        const isPaused = r.sharingPausedUntil > now;
        const typeCell = el('div', { className: 'type-cell' }, [
          el('span', { className: `badge-pill ${r.isPrivate ? 'pill-private' : 'pill-public'}`, text: r.isPrivate ? 'Private E2EE' : 'Public' }),
          isPaused ? el('span', { className: 'badge-pill pill-warn', text: 'Paused' }) : null
        ]);

        const userBadge = r.userCount > 0
          ? el('span', { className: 'badge-pill pill-online' }, [el('span', { className: 'dot-online' }), `${r.userCount} online`])
          : el('span', { className: 'badge-pill pill-muted', text: '0 idle' });

        const actionNodes = [];
        if (perms.canEnter && !r.isPrivate) {
          actionNodes.push(el('a', {
            href: `/admin/enter?room=${encodeURIComponent(r.id)}`,
            className: 'btn-table-action btn-enter',
            title: 'Enter room as Dev Admin',
            text: 'Enter'
          }));
        }
        if (perms.canPause) {
          actionNodes.push(buildActionForm(
            isPaused ? 'resumeSharing' : 'pauseSharing',
            { room: r.id },
            isPaused ? 'Resume' : 'Pause 10m',
            'btn-clear',
            isPaused ? 'Resume sharing in this room?' : 'Pause new messages, files and edits for 10 minutes? Existing messages remain readable.'
          ));
        }
        if (perms.canClear && r.msgCount > 0) {
          actionNodes.push(buildActionForm(
            'clearChat',
            { room: r.id },
            'Clear',
            'btn-clear',
            `Clear all ${r.msgCount} messages in room '${r.id}'?`
          ));
        }
        if (perms.canDelete && r.id !== 'public') {
          actionNodes.push(buildActionForm(
            'deleteRoom',
            { room: r.id },
            'Delete',
            'btn-delete',
            `Terminate room '${r.id}'? All connected users will be disconnected.`
          ));
        }
        if (actionNodes.length === 0) {
          actionNodes.push(el('span', { className: 'muted-sub', text: 'Read-only' }));
        }

        const row = el('tr', {
          'data-room-id': r.id,
          'data-room-type': r.isPrivate ? 'private' : 'public',
          'data-users': r.userCount,
          'data-messages': r.msgCount,
          'data-files': r.fileCount,
          'data-bytes': r.totalBytes,
          'data-created': r.createdAt,
          'data-active': r.lastActiveAt,
          'data-paused': isPaused ? '1' : '0'
        }, [
          el('td', null, el('div', { className: 'room-id-cell' }, [
            el('code', { className: 'room-id-text', title: r.id, text: displayRoomId(r.id) }),
            el('button', {
              type: 'button',
              className: 'copy-room-id',
              'data-room': r.id,
              title: `Copy full Room ID (${r.id})`,
              'aria-label': `Copy room ID ${r.id}`
            }, COPY_ICON())
          ])),
          el('td', null, typeCell),
          el('td', { className: 'num-cell' }, userBadge),
          el('td', { className: 'content-cell' }, [
            el('strong', { text: String(r.msgCount) }),
            ' ',
            el('span', { className: 'muted-sub', text: `msgs · ${r.fileCount} files · ${formatBytes(r.totalBytes)}` })
          ]),
          el('td', { className: 'activity-cell' }, [
            el('div', { text: timeAgo(r.lastActiveAt) }),
            el('div', { className: 'muted-sub', text: `Created ${timeAgo(r.createdAt)}` })
          ]),
          el('td', { className: 'actions-cell' }, el('div', { className: 'row-actions' }, actionNodes))
        ]);
        frag.appendChild(row);
      }
    }

    tbody.replaceChildren(frag);
  }

  function renderTrafficTable(traffic) {
    const tbody = document.getElementById('traffic-tbody');
    if (!tbody) return;
    const entries = Object.entries(traffic.byType || {}).sort((a, b) => b[1] - a[1]);
    const frag = document.createDocumentFragment();
    if (entries.length === 0) {
      frag.appendChild(el('tr', null, el('td', { colspan: '3', className: 'empty-cell', text: 'No WebSocket outbound traffic recorded since boot.' })));
    } else {
      for (const [type, bytes] of entries) {
        const pct = traffic.outboundBytes ? Math.min(100, (100 * bytes) / traffic.outboundBytes) : 0;
        const fill = el('div', { className: 'share-bar-fill' });
        fill.style.width = `${pct.toFixed(1)}%`;
        frag.appendChild(el('tr', null, [
          el('td', null, el('code', { text: type })),
          el('td', { className: 'num-cell', text: `${(bytes / 1048576).toFixed(2)} MiB` }),
          el('td', null, el('div', { className: 'share-cell' }, [
            el('div', { className: 'share-bar-bg' }, fill),
            el('span', { text: `${pct.toFixed(1)}%` })
          ]))
        ]));
      }
    }
    tbody.replaceChildren(frag);
    setText('traffic-totals', `${(traffic.outboundBytes / 1048576).toFixed(2)} MiB out · ${(traffic.inboundBytes / 1048576).toFixed(2)} MiB in`);
  }

  function renderReportsTable(reports) {
    const tbody = document.getElementById('reports-tbody');
    if (!tbody || tbody.contains(document.activeElement)) return;
    const frag = document.createDocumentFragment();
    if (!reports || reports.length === 0) {
      frag.appendChild(el('tr', null, el('td', { colspan: '5', className: 'empty-cell', text: 'No reports received.' })));
    } else {
      for (const r of reports) {
        const actionNodes = [];
        if (r.status === 'open' && perms.canResolve) {
          actionNodes.push(buildActionForm('resolveReport', { report: r.id }, 'Resolve', 'btn-clear', 'Mark this report resolved?'));
          actionNodes.push(buildActionForm('muteReportedUser', { report: r.id }, 'Mute 10m', 'btn-clear', 'Restrict this sender in this room for 10 minutes? Reports are unverified.'));
        } else {
          actionNodes.push(el('span', { className: 'muted-sub', text: r.status === 'open' ? 'Read-only access' : 'Reviewed' }));
        }
        frag.appendChild(el('tr', null, [
          el('td', { text: r.at }),
          el('td', null, [el('code', { text: r.room }), el('div', { className: 'muted-sub', text: r.messageId })]),
          el('td', { text: r.reason }),
          el('td', null, el('span', { className: `badge-pill ${r.status === 'open' ? 'pill-warn' : 'pill-muted'}`, text: r.status })),
          el('td', null, el('div', { className: 'row-actions' }, actionNodes))
        ]));
      }
    }
    tbody.replaceChildren(frag);
  }

  function renderAuditTable(entries) {
    const tbody = document.getElementById('audit-tbody');
    if (!tbody) return;
    const frag = document.createDocumentFragment();
    if (!entries || entries.length === 0) {
      frag.appendChild(el('tr', null, el('td', { colspan: '5', className: 'empty-cell', text: 'No admin actions recorded yet.' })));
    } else {
      for (const e of entries) {
        frag.appendChild(el('tr', null, [
          el('td', { text: e.at }),
          el('td', null, el('span', { className: 'badge-pill pill-muted', text: e.actor })),
          el('td', null, el('code', { text: e.action })),
          el('td', null, el('code', { text: e.room || 'All rooms' })),
          el('td', { text: e.outcome })
        ]));
      }
    }
    tbody.replaceChildren(frag);
  }

  function applySnapshot(data) {
    if (!data || !data.summary) return;
    const { summary, visitors, memory, traffic, cluster, fileStorage, security } = data;
    latestRooms = Array.isArray(data.roomList) ? data.roomList : [];

    setText('kpi-users', summary.totalUsers);
    setText('kpi-users-sub', `${summary.publicUsers} Public · ${summary.privateUsers} Private · ${traffic.staleClients || 0} stale evicted`);
    setText('kpi-rooms', summary.totalRooms);
    setText('kpi-rooms-sub', `${summary.publicRooms} Public · ${summary.privateRooms} Private · ${summary.idleRooms} idle`);

    const contentNode = document.getElementById('kpi-content');
    if (contentNode) contentNode.replaceChildren(document.createTextNode(`${summary.totalMessages} `), el('span', { className: 'metric-unit', text: 'msgs' }));
    setText('kpi-content-sub', `${summary.totalFiles} files · ${formatBytes(summary.totalContentBytes)} · ${fileStorage.mode === 'r2' ? 'R2 + Valkey' : 'RAM'}`);

    setText('kpi-visitors', visitors.today);
    setText('kpi-visitors-sub', `Daily HMAC hashes (${visitors.source}) · UTC ${visitors.date}`);

    const trafficNode = document.getElementById('kpi-traffic');
    if (trafficNode) trafficNode.replaceChildren(document.createTextNode(`${(traffic.outboundBytes / 1048576).toFixed(1)} `), el('span', { className: 'metric-unit', text: 'MiB out' }));
    setText('kpi-traffic-sub', `${(traffic.inboundBytes / 1048576).toFixed(1)} MiB in · ${traffic.throttled} throttled · ${traffic.slowClients} slow`);

    const memNode = document.getElementById('kpi-memory');
    if (memNode) memNode.replaceChildren(document.createTextNode(`${memory.rssMB} `), el('span', { className: 'metric-unit', text: 'MB RSS' }));
    setText('kpi-memory-sub', `Heap ${memory.heapUsedMB} / ${memory.heapLimitMB} MB cap (${memory.heapLimitPercent}%) · Up ${formatUptime(data.uptimeSeconds)}`);
    const memBar = document.getElementById('kpi-memory-bar');
    if (memBar) {
      memBar.style.width = `${memory.heapLimitPercent}%`;
      memBar.className = `progress-bar-fill ${memory.heapLimitPercent >= 85 ? 'bar-crit' : memory.heapLimitPercent >= 65 ? 'bar-warn' : 'bar-ok'}`;
    }

    const clusterTotal = (cluster.cacheHits || 0) + (cluster.cacheMisses || 0);
    const cachePct = clusterTotal > 0 ? Math.round(((cluster.cacheHits || 0) / clusterTotal) * 100) : 100;
    setText('env-runtime-title', `Backend v${data.buildId} · Proto 3`);
    setText('env-runtime-sub', `${cluster.mode === 'valkey' ? `Cluster: Valkey/Redis (${cluster.prefix}) · ${cluster.latencyMs !== null ? `${cluster.latencyMs}ms RTT` : 'Connected'}` : 'Single process'}`);
    setText('env-storage-sub', `${fileStorage.objectsCount || 0} tracked objects · ${formatBytes(summary.totalContentBytes)}`);
    setText('env-cache-title', cluster.mode === 'valkey' ? `${cachePct}% cluster cache hit` : 'Local memory store');
    setText('env-cache-sub', cluster.mode === 'valkey'
      ? `Shared Valkey audit · ${cluster.reconciliation?.runs || 0} sync runs`
      : (data.auditPersistence?.configured ? 'File + memory audit' : 'In-memory audit (resets on boot)'));

    setText('tab-badge-rooms', summary.totalRooms);
    const repBadge = document.getElementById('tab-badge-reports');
    if (repBadge) {
      repBadge.textContent = String(summary.openReports > 0 ? summary.openReports : (data.reports || []).length);
      repBadge.className = `tab-badge${summary.openReports > 0 ? ' badge-warn' : ''}`;
    }
    setText('tab-badge-audit', (data.adminActions || []).length);

    setText('rooms-count-title', summary.totalRooms);
    setText('filter-all', `All (${summary.totalRooms})`);
    setText('filter-public', `Public (${summary.publicRooms})`);
    setText('filter-private', `Private (${summary.privateRooms})`);
    setText('filter-idle', `Idle (${summary.idleRooms})`);

    setText('tel-stale', traffic.staleClients || 0);
    setText('tel-mutes', summary.activeMutes);
    setText('tel-failed', summary.failedLogins);

    setText('cl-mode-badge', cluster.mode === 'valkey' ? 'Valkey Cluster' : 'Single Process');
    setText('cl-prefix', cluster.prefix || 'local');
    setText('cl-latency', cluster.latencyMs !== null ? `${cluster.latencyMs} ms` : '—');
    setText('cl-cache', cluster.mode === 'valkey' ? `${cachePct}% (${cluster.cacheHits || 0}/${clusterTotal})` : '—');
    setText('cl-cas', cluster.mode === 'valkey' ? `${cluster.casCommits || 0} / ${cluster.casRetries || 0}` : '—');
    setText('cl-coalesced', cluster.mode === 'valkey' ? (cluster.coalescedLoads || 0) : '—');
    setText('cl-recon', cluster.mode === 'valkey' ? `${cluster.reconciliation?.runs || 0} (${cluster.reconciliation?.recoveredMessages || 0} rec)` : '—');
    setText('cl-r2', fileStorage.mode === 'r2' ? `${fileStorage.objectsCount || 0} objects` : 'Memory only');
    setText('cl-drops', `${traffic.throttled} / ${traffic.slowClients} / ${traffic.staleClients || 0}`);

    if (security) {
      renderRoomsTable(latestRooms);
      renderTrafficTable(traffic);
      renderReportsTable(data.reports);
      renderAuditTable(data.adminActions);
    }
    setText('last-synced', `Last synced ${new Date(data.timestamp || Date.now()).toLocaleTimeString()}`);
  }

  async function syncNow() {
    if (syncInFlight) return;
    syncInFlight = true;
    const pill = document.getElementById('live-pill');
    const label = document.getElementById('live-label');
    if (label && !paused) label.textContent = 'Syncing...';
    try {
      const res = await fetch('/admin/metrics', { credentials: 'same-origin', cache: 'no-store' });
      if (res.status === 403 || res.status === 401) {
        window.location.href = '/admin';
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      applySnapshot(data);
      if (pill) pill.classList.remove('error');
      if (label && !paused) label.textContent = 'Live · 15s sync';
    } catch {
      if (pill) pill.classList.add('error');
      if (label) label.textContent = 'Sync error';
    } finally {
      syncInFlight = false;
      countdown = 15;
    }
  }

  // Tab switching
  const tabBtns = document.querySelectorAll('.tab-btn[data-tab]');
  const tabPanels = document.querySelectorAll('.tab-panel');
  function activateTab(tabName) {
    for (const btn of tabBtns) {
      const match = btn.getAttribute('data-tab') === tabName;
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-selected', match ? 'true' : 'false');
    }
    for (const panel of tabPanels) {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    }
    try { sessionStorage.setItem('shareli_admin_tab', tabName); } catch {}
  }
  for (const btn of tabBtns) {
    btn.addEventListener('click', () => activateTab(btn.getAttribute('data-tab')));
  }
  try {
    const savedTab = sessionStorage.getItem('shareli_admin_tab');
    if (savedTab && document.getElementById(`panel-${savedTab}`)) activateTab(savedTab);
  } catch {}

  // Filters, search, sort
  const searchInput = document.getElementById('room-search');
  const sortSelect = document.getElementById('room-sort');
  const filterTabs = document.querySelectorAll('.filter-tab[data-filter]');

  for (const tab of filterTabs) {
    tab.addEventListener('click', () => {
      for (const t of filterTabs) t.classList.remove('active');
      tab.classList.add('active');
      activeFilter = tab.getAttribute('data-filter') || 'all';
      renderRoomsTable(latestRooms);
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value.toLowerCase().trim();
      renderRoomsTable(latestRooms);
    });
  }

  if (sortSelect) {
    sortSelect.addEventListener('change', () => {
      activeSort = sortSelect.value || 'users';
      renderRoomsTable(latestRooms);
    });
  }

  // Copy room ID button delegation
  document.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('.copy-room-id');
    if (copyBtn) {
      const id = copyBtn.getAttribute('data-room');
      if (!id) return;
      try {
        await navigator.clipboard.writeText(id);
        copyBtn.replaceChildren(CHECK_ICON(), el('span', { text: 'Copied' }));
        copyBtn.classList.add('copied');
        setTimeout(() => {
          copyBtn.replaceChildren(COPY_ICON());
          copyBtn.classList.remove('copied');
        }, 1500);
      } catch {}
      return;
    }

    const confirmBtn = e.target.closest('button[data-confirm]');
    if (confirmBtn) {
      const msg = confirmBtn.getAttribute('data-confirm');
      if (msg && !window.confirm(msg)) {
        e.preventDefault();
      }
    }
  });

  // Broadcast counter
  const bMsg = document.getElementById('broadcast-msg');
  const bCounter = document.getElementById('broadcast-counter');
  if (bMsg && bCounter) {
    bMsg.addEventListener('input', () => {
      const len = bMsg.value.length;
      bCounter.textContent = `${len}/300`;
      bCounter.style.color = len > 280 ? '#f87171' : '#98a2b3';
    });
  }

  // Inline health status probe
  const checkStatusBtn = document.getElementById('check-status-btn');
  const healthProbeResult = document.getElementById('health-probe-result');
  if (checkStatusBtn && healthProbeResult) {
    checkStatusBtn.addEventListener('click', async () => {
      checkStatusBtn.disabled = true;
      healthProbeResult.hidden = false;
      healthProbeResult.classList.remove('error');
      healthProbeResult.textContent = 'Probing...';
      try {
        const t0 = performance.now();
        const [statusRes, metricsRes] = await Promise.all([
          fetch('/api/status', { cache: 'no-store' }),
          fetch('/admin/metrics', { credentials: 'same-origin', cache: 'no-store' })
        ]);
        const rtt = Math.round(performance.now() - t0);
        if (!statusRes.ok) throw new Error(`HTTP ${statusRes.status}`);
        const statusJson = await statusRes.json();
        const metricsJson = metricsRes.ok ? await metricsRes.json() : null;
        if (metricsJson) applySnapshot(metricsJson);
        const valkeyStr = metricsJson?.cluster?.mode === 'valkey' && metricsJson.cluster.latencyMs !== null
          ? ` · Valkey ${metricsJson.cluster.latencyMs}ms`
          : '';
        healthProbeResult.textContent = `Healthy · ${rtt}ms · v${statusJson.buildId}${valkeyStr}`;
      } catch (err) {
        healthProbeResult.classList.add('error');
        healthProbeResult.textContent = `Check failed (${err.message || 'error'})`;
      } finally {
        checkStatusBtn.disabled = false;
      }
    });
  }

  // Live auto-sync timer (no hard page reload!)
  const timerEl = document.getElementById('refresh-timer');
  const pauseBtn = document.getElementById('pause-refresh-btn');
  const syncNowBtn = document.getElementById('sync-now-btn');
  const syncFooterBtn = document.getElementById('sync-footer-btn');

  if (syncNowBtn) syncNowBtn.addEventListener('click', () => { void syncNow(); });
  if (syncFooterBtn) syncFooterBtn.addEventListener('click', () => { void syncNow(); });

  if (pauseBtn) {
    pauseBtn.addEventListener('click', () => {
      paused = !paused;
      const pill = document.getElementById('live-pill');
      const label = document.getElementById('live-label');
      if (paused) {
        pauseBtn.textContent = 'Resume Sync';
        pauseBtn.classList.add('paused');
        if (pill) pill.classList.add('paused');
        if (label) label.textContent = 'Sync paused';
        if (timerEl) timerEl.textContent = 'Paused';
      } else {
        pauseBtn.textContent = 'Pause Sync';
        pauseBtn.classList.remove('paused');
        if (pill) pill.classList.remove('paused');
        if (label) label.textContent = 'Live · 15s sync';
        countdown = 15;
        if (timerEl) timerEl.textContent = '15s';
      }
    });
  }

  setInterval(() => {
    if (paused || syncInFlight) return;
    countdown--;
    if (countdown <= 0) {
      void syncNow();
      return;
    }
    if (timerEl) timerEl.textContent = `${countdown}s`;
  }, 1000);
});
