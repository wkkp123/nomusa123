(() => {
  'use strict';

  const STORAGE_KEY = 'mgmt_anki_state_v1';
  const THEME_KEY = 'mgmt_anki_theme';
  const CIRCLED = ['', '①', '②', '③', '④', '⑤'];

  let DATA = null;
  let TOPIC_MAP = new Map();
  let PART_MAP = new Map();
  let QUESTION_MAP = new Map();

  // Persistent user state
  let userState = loadUserState();

  // Session runtime state
  let currentView = 'dashboard';
  let currentTopicId = null;
  let ankiDeck = [];
  let ankiIndex = 0;
  let ankiRevealed = false;
  let ankiSelectedChoice = null;
  let bankFiltered = [];
  let bankRenderLimit = 40;

  function defaultUserState() {
    return {
      cards: {}, // qId -> { reps, interval, ease, due, lapses, lastResult, attempts, correct }
      bookmarks: {}, // qId -> true
      conceptBookmarks: {}, // topicId -> true
    };
  }

  function loadUserState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultUserState();
      const parsed = JSON.parse(raw);
      return {
        cards: parsed.cards || {},
        bookmarks: parsed.bookmarks || {},
        conceptBookmarks: parsed.conceptBookmarks || {},
      };
    } catch {
      return defaultUserState();
    }
  }

  function saveUserState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(userState));
    } catch (e) {
      console.error('Failed to save state:', e);
    }
  }

  // SM-2 Spaced Repetition
  function getCard(qId) {
    return userState.cards[qId] || {
      reps: 0,
      interval: 0, // days
      ease: 2.5,
      due: 0,
      lapses: 0,
      lastResult: null,
      attempts: 0,
      correct: 0,
    };
  }

  function computeNextSchedule(card, rating) {
    // rating: 1=Again, 2=Hard, 3=Good, 4=Easy
    let { reps, interval, ease, lapses } = card;
    const now = Date.now();
    const DAY = 86400000;
    const MIN = 60000;

    if (rating === 1) {
      reps = 0;
      interval = 0;
      lapses += 1;
      ease = Math.max(1.3, ease - 0.2);
      return { reps, interval, ease, lapses, due: now + 10 * MIN, label: '10분 후' };
    }

    if (reps === 0) {
      if (rating === 2) { interval = 0.5; }
      else if (rating === 3) { interval = 1; }
      else { interval = 4; }
      reps = 1;
    } else if (reps === 1) {
      if (rating === 2) { interval = 1; }
      else if (rating === 3) { interval = 3; }
      else { interval = 6; }
      reps = 2;
    } else {
      if (rating === 2) {
        interval = Math.max(1, Math.round(interval * 1.2));
        ease = Math.max(1.3, ease - 0.15);
      } else if (rating === 3) {
        interval = Math.max(1, Math.round(interval * ease));
      } else {
        interval = Math.max(2, Math.round(interval * ease * 1.3));
        ease = ease + 0.15;
      }
      reps += 1;
    }

    const due = now + interval * DAY;
    const label = interval < 1 ? '12시간' : interval === 1 ? '1일' : `${interval}일`;
    return { reps, interval, ease: Number(ease.toFixed(2)), lapses, due, label };
  }

  function isCardDue(qId) {
    const c = userState.cards[qId];
    if (!c) return false;
    return c.due <= Date.now();
  }

  function isCardNew(qId) {
    return !userState.cards[qId] || userState.cards[qId].attempts === 0;
  }

  function isCardWrong(qId) {
    const c = userState.cards[qId];
    return c && (c.lastResult === false || c.lapses > 0 && c.reps === 0);
  }

  // Helpers
  function esc(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function highlightExplanation(text) {
    return esc(text).replace(/([①②③④⑤])/g, '<strong>$1</strong>');
  }

  function shuffle(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // Theme
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY) || 'light';
    document.documentElement.setAttribute('data-theme', saved);
    updateThemeBtn();
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
    updateThemeBtn();
  }

  function updateThemeBtn() {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    const btn = document.getElementById('btn-theme');
    if (btn) btn.textContent = cur === 'dark' ? '☀️ 라이트 모드' : '🌙 다크 모드';
  }

  // Initialization
  async function init() {
    initTheme();
    bindGlobalEvents();

    try {
      const res = await fetch('data/book_data.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      DATA = await res.json();
    } catch (err) {
      document.getElementById('view-dashboard').innerHTML = `
        <div class="empty-state">
          <h3>데이터 파일을 불러올 수 없습니다</h3>
          <p class="muted">${esc(err.message)} — 로컬 서버(<code>python3 -m http.server</code>)로 실행했는지 확인하세요.</p>
        </div>`;
      return;
    }

    DATA.parts.forEach(p => PART_MAP.set(p.id, p));
    DATA.topics.forEach(t => TOPIC_MAP.set(t.id, t));
    DATA.questions.forEach(q => QUESTION_MAP.set(q.id, q));

    if (DATA.topics.length > 0) currentTopicId = DATA.topics[0].id;

    populateFilters();
    renderTOC();
    refreshAllBadges();
    renderDashboard();

    // Restore last viewed tab, topic, search/filters, and scroll (separate key so userState is untouched)
    const VIEW_STORAGE_KEY = 'mgmt_anki_view_v1';
    let restoredView = null;
    try {
      const raw = localStorage.getItem(VIEW_STORAGE_KEY);
      if (raw) {
        restoredView = JSON.parse(raw);
        if (restoredView.currentTopicId && TOPIC_MAP.has(restoredView.currentTopicId)) {
          currentTopicId = restoredView.currentTopicId;
        }
        const qsEl = document.getElementById('quick-search');
        const bsEl = document.getElementById('bank-search');
        const bpEl = document.getElementById('bank-part-filter');
        const beEl = document.getElementById('bank-exam-filter');
        const bstatEl = document.getElementById('bank-status-filter');
        if (qsEl && typeof restoredView.quickSearch === 'string') qsEl.value = restoredView.quickSearch;
        if (bsEl && typeof restoredView.bankSearch === 'string') bsEl.value = restoredView.bankSearch;
        if (bpEl && typeof restoredView.bankPart === 'string') bpEl.value = restoredView.bankPart;
        if (beEl && typeof restoredView.bankExam === 'string') beEl.value = restoredView.bankExam;
        if (bstatEl && typeof restoredView.bankStatus === 'string') bstatEl.value = restoredView.bankStatus;
      }
    } catch (e) {}

    if (currentTopicId) renderConcept(currentTopicId);
    rebuildAnkiDeck();
    renderBank();

    if (restoredView && restoredView.currentView) {
      switchView(restoredView.currentView);
      const applySavedScroll = () => {
        const mainEl = document.querySelector('.main-content, .content-area, main');
        const sidebarEl = document.getElementById('sidebar');
        if (mainEl && typeof restoredView.mainScroll === 'number') mainEl.scrollTop = restoredView.mainScroll;
        if (sidebarEl && typeof restoredView.sidebarScroll === 'number') sidebarEl.scrollTop = restoredView.sidebarScroll;
        if (typeof restoredView.winScroll === 'number' && restoredView.winScroll > 0) window.scrollTo(0, restoredView.winScroll);
      };
      requestAnimationFrame(() => {
        applySavedScroll();
        setTimeout(applySavedScroll, 100);
      });
    }

    let viewSaveTimer = null;
    const saveViewState = () => {
      try {
        const mainEl = document.querySelector('.main-content, .content-area, main');
        const sidebarEl = document.getElementById('sidebar');
        localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify({
          currentView,
          currentTopicId,
          quickSearch: document.getElementById('quick-search')?.value || '',
          bankSearch: document.getElementById('bank-search')?.value || '',
          bankPart: document.getElementById('bank-part-filter')?.value || '',
          bankExam: document.getElementById('bank-exam-filter')?.value || '',
          bankStatus: document.getElementById('bank-status-filter')?.value || '',
          mainScroll: mainEl ? mainEl.scrollTop : 0,
          sidebarScroll: sidebarEl ? sidebarEl.scrollTop : 0,
          winScroll: window.scrollY || 0,
        }));
      } catch (e) {}
    };
    const scheduleSaveViewState = () => {
      clearTimeout(viewSaveTimer);
      viewSaveTimer = setTimeout(saveViewState, 150);
    };
    const mainForPersist = document.querySelector('.main-content, .content-area, main');
    if (mainForPersist) mainForPersist.addEventListener('scroll', scheduleSaveViewState, { passive: true });
    const sidebarForPersist = document.getElementById('sidebar');
    if (sidebarForPersist) sidebarForPersist.addEventListener('scroll', scheduleSaveViewState, { passive: true });
    window.addEventListener('scroll', scheduleSaveViewState, { passive: true });
    document.addEventListener('click', scheduleSaveViewState, { passive: true });
    document.addEventListener('input', scheduleSaveViewState, { passive: true });
    document.addEventListener('change', scheduleSaveViewState, { passive: true });
    window.addEventListener('beforeunload', saveViewState);
    window.addEventListener('pagehide', saveViewState);
  }

  function populateFilters() {
    const exams = [...new Set(DATA.questions.map(q => q.exam).filter(Boolean))].sort();

    // Concept selector
    const cSel = document.getElementById('concept-topic-select');
    cSel.innerHTML = DATA.topics
      .map(t => `<option value="${esc(t.id)}">TOPIC ${esc(t.id)} · ${esc(t.title)}</option>`)
      .join('');

    // Part selectors
    const partOpts = '<option value="">전체 PART</option>' +
      DATA.parts.map(p => `<option value="${esc(p.id)}">${esc(p.id)} ${esc(p.title)}</option>`).join('');
    document.getElementById('anki-part-filter').innerHTML = partOpts;
    document.getElementById('bank-part-filter').innerHTML = partOpts;

    // Topic selector for Anki
    populateAnkiTopics('');

    // Exam selectors
    const examOpts = '<option value="">전체 시험</option>' +
      exams.map(e => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
    document.getElementById('anki-exam-filter').innerHTML = examOpts;
    document.getElementById('bank-exam-filter').innerHTML = examOpts;
  }

  function populateAnkiTopics(partId) {
    const topics = partId
      ? DATA.topics.filter(t => t.partId === partId)
      : DATA.topics;
    const sel = document.getElementById('anki-topic-filter');
    const prev = sel.value;
    sel.innerHTML = '<option value="">전체 TOPIC</option>' +
      topics.map(t => `<option value="${esc(t.id)}">TOPIC ${esc(t.id)} · ${esc(t.title)}</option>`).join('');
    if (topics.some(t => t.id === prev)) sel.value = prev;
  }

  function renderTOC() {
    const qCountByTopic = {};
    DATA.questions.forEach(q => {
      qCountByTopic[q.topicId] = (qCountByTopic[q.topicId] || 0) + 1;
    });

    const container = document.getElementById('toc-tree');
    container.innerHTML = DATA.parts.map(part => {
      const topics = part.topicIds.map(id => TOPIC_MAP.get(id)).filter(Boolean);
      return `
        <div class="toc-part">
          <button class="toc-part-btn" data-part-toggle="${esc(part.id)}">
            <span>${esc(part.id)} ${esc(part.title)}</span>
            <span>▾</span>
          </button>
          <div class="toc-topics">
            ${topics.map(t => `
              <button class="toc-topic-btn ${t.id === currentTopicId ? 'active' : ''}" data-topic-jump="${esc(t.id)}">
                <span class="toc-num">${esc(t.id)}</span>
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.title)}</span>
                <span class="toc-qcount">${qCountByTopic[t.id] || 0}</span>
              </button>
            `).join('')}
          </div>
        </div>
      `;
    }).join('');
  }

  function refreshAllBadges() {
    if (!DATA) return;
    const totalQ = DATA.questions.length;
    const dueCount = DATA.questions.filter(q => isCardDue(q.id)).length;
    const newCount = DATA.questions.filter(q => isCardNew(q.id)).length;

    document.getElementById('badge-topics').textContent = DATA.topics.length;
    document.getElementById('badge-questions').textContent = totalQ;
    document.getElementById('badge-due').textContent = dueCount > 0 ? dueCount : newCount;
  }

  // Navigation
  function switchView(viewName) {
    currentView = viewName;
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.add('active');

    document.querySelectorAll('.nav-item').forEach(b => {
      b.classList.toggle('active', b.dataset.view === viewName);
    });

    const titles = {
      dashboard: '대시보드',
      concepts: '개념서',
      anki: 'Anki 문제풀이',
      bank: '문제은행 · 검색',
    };
    document.getElementById('topbar-title').textContent = titles[viewName] || '';

    if (viewName === 'dashboard') renderDashboard();
    if (viewName === 'anki') renderAnkiCard();
    closeMobileSidebar();
  }

  // Dashboard
  function renderDashboard() {
    if (!DATA) return;
    const totalQ = DATA.questions.length;
    let dueCount = 0;
    let studiedCount = 0;
    let masteredCount = 0;
    let totalAttempts = 0;
    let totalCorrect = 0;
    let wrongCount = 0;
    const bmCount = Object.keys(userState.bookmarks).filter(k => userState.bookmarks[k]).length;

    DATA.questions.forEach(q => {
      const c = userState.cards[q.id];
      if (c && c.attempts > 0) {
        studiedCount++;
        totalAttempts += c.attempts;
        totalCorrect += c.correct || 0;
        if (c.due <= Date.now()) dueCount++;
        if (c.reps >= 2 && c.interval >= 3) masteredCount++;
        if (isCardWrong(q.id)) wrongCount++;
      }
    });

    document.getElementById('hero-subtitle').textContent =
      `총 ${DATA.parts.length}개 PART · ${DATA.topics.length}개 TOPIC 개념서 · ${totalQ.toLocaleString()}개 기출 객관식 수록`;
    document.getElementById('stat-due').textContent = dueCount.toLocaleString();
    document.getElementById('stat-studied').textContent = `${studiedCount.toLocaleString()} / ${totalQ.toLocaleString()}`;
    document.getElementById('stat-mastery').textContent =
      `숙달 ${masteredCount}문제 (${totalQ ? Math.round((masteredCount / totalQ) * 100) : 0}%)`;
    document.getElementById('stat-accuracy').textContent =
      totalAttempts ? `${Math.round((totalCorrect / totalAttempts) * 100)}%` : '-';
    document.getElementById('stat-attempts').textContent = `총 ${totalAttempts.toLocaleString()}회 풀이`;
    document.getElementById('stat-wrong-bm').textContent = `${wrongCount} · ${bmCount}`;

    const partsEl = document.getElementById('dashboard-parts');
    partsEl.innerHTML = DATA.parts.map(part => {
      const partQs = DATA.questions.filter(q => q.partId === part.id);
      const partStudied = partQs.filter(q => userState.cards[q.id]?.attempts > 0).length;
      const pct = partQs.length ? Math.round((partStudied / partQs.length) * 100) : 0;
      const topics = part.topicIds.map(id => TOPIC_MAP.get(id)).filter(Boolean);

      return `
        <div class="part-card">
          <div class="part-card-head">
            <div class="part-card-title">${esc(part.id)} ${esc(part.title)}</div>
            <div class="part-card-meta">${partStudied}/${partQs.length} (${pct}%)</div>
          </div>
          <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
          <div class="part-topic-chips">
            ${topics.map(t => `
              <button class="topic-chip" data-open-concept="${esc(t.id)}">${esc(t.id)}. ${esc(t.title)}</button>
            `).join('')}
          </div>
        </div>
      `;
    }).join('');
  }

  // Concept Viewer
  function buildConceptHTML(topic) {
    if (!topic) return '<div class="empty-state"><h3>토픽을 선택해 주세요</h3></div>';
    const qCount = DATA.questions.filter(q => q.topicId === topic.id).length;

    const sectionsHtml = (topic.sections && topic.sections.length > 0)
      ? topic.sections.map(sec => `
          <div class="concept-section">
            ${sec.heading ? `<h3>${esc(sec.heading)}</h3>` : ''}
            ${sec.items.map(it => `<div class="concept-line lvl-${it.level || 1}">${highlightExplanation(it.text)}</div>`).join('')}
          </div>
        `).join('')
      : `<div class="concept-section"><pre style="white-space:pre-wrap;font-family:inherit;">${esc(topic.rawText || '개념 요약 텍스트가 없습니다.')}</pre></div>`;

    return `
      <div class="concept-header">
        <div>
          <span class="concept-topic-badge">TOPIC ${esc(topic.id)}</span>
          <span class="concept-part-badge">${esc(topic.partId)} ${esc(topic.partTitle)} · p.${(topic.pages || []).join(', ')}</span>
          <h2 class="concept-title">${esc(topic.title)}</h2>
        </div>
        <span class="pill topic">관련 기출 ${qCount}문제</span>
      </div>
      ${sectionsHtml}
    `;
  }

  function applySearchHighlights(rootEl, query) {
    if (!rootEl) return;
    rootEl.querySelectorAll('mark.search-hit').forEach(m => {
      const parent = m.parentNode;
      if (!parent) return;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize();
    });

    const q = (query || '').trim();
    if (!q) return;

    const tokens = Array.from(new Set(q.split(/\s+/).filter(Boolean)))
      .sort((a, b) => b.length - a.length);
    if (!tokens.length) return;

    const escaped = tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const regex = new RegExp(`(${escaped.join('|')})`, 'gi');

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest('script, style, textarea, input, select, option, button, svg, mark.search-hit')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const textNodes = [];
    let n;
    while ((n = walker.nextNode())) textNodes.push(n);

    for (const node of textNodes) {
      const val = node.nodeValue;
      regex.lastIndex = 0;
      if (!regex.test(val)) continue;
      regex.lastIndex = 0;

      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      let match;
      while ((match = regex.exec(val)) !== null) {
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(val.slice(lastIdx, match.index)));
        }
        const mark = document.createElement('mark');
        mark.className = 'search-hit';
        mark.textContent = match[0];
        frag.appendChild(mark);
        lastIdx = match.index + match[0].length;
        if (match[0].length === 0) break;
      }
      if (lastIdx < val.length) {
        frag.appendChild(document.createTextNode(val.slice(lastIdx)));
      }
      if (node.parentNode) {
        node.parentNode.replaceChild(frag, node);
      }
    }
  }

  function getActiveManagementQuery() {
    const qs = (document.getElementById('quick-search')?.value || '').trim();
    const bs = (document.getElementById('bank-search')?.value || '').trim();
    return bs || qs;
  }

  function renderConcept(topicId) {
    currentTopicId = topicId;
    const topic = TOPIC_MAP.get(topicId);
    const sel = document.getElementById('concept-topic-select');
    if (sel) sel.value = topicId;

    const articleEl = document.getElementById('concept-article');
    articleEl.innerHTML = buildConceptHTML(topic);
    applySearchHighlights(articleEl, getActiveManagementQuery());

    const qCount = DATA.questions.filter(q => q.topicId === topicId).length;
    document.getElementById('btn-practice-topic').textContent = `이 토픽 문제 풀기 (${qCount}문제)`;

    document.querySelectorAll('.toc-topic-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.topicJump === topicId);
    });
  }

  // Anki Engine
  function rebuildAnkiDeck(customQuestions = null) {
    if (!DATA) return;
    let pool = customQuestions ? customQuestions.slice() : DATA.questions.slice();

    if (!customQuestions) {
      const partId = document.getElementById('anki-part-filter').value;
      const topicId = document.getElementById('anki-topic-filter').value;
      const exam = document.getElementById('anki-exam-filter').value;
      const status = document.getElementById('anki-status-filter').value;

      if (partId) pool = pool.filter(q => q.partId === partId);
      if (topicId) pool = pool.filter(q => q.topicId === topicId);
      if (exam) pool = pool.filter(q => q.exam === exam);

      if (status === 'due') {
        const due = pool.filter(q => isCardDue(q.id));
        const fresh = pool.filter(q => isCardNew(q.id));
        pool = [...due, ...fresh];
      } else if (status === 'due_only') {
        pool = pool.filter(q => isCardDue(q.id));
      } else if (status === 'new') {
        pool = pool.filter(q => isCardNew(q.id));
      } else if (status === 'wrong') {
        pool = pool.filter(q => isCardWrong(q.id));
      } else if (status === 'bookmarked') {
        pool = pool.filter(q => userState.bookmarks[q.id]);
      }
    }

    const order = document.getElementById('anki-order-filter').value;
    if (order === 'random') pool = shuffle(pool);

    ankiDeck = pool;
    ankiIndex = 0;
    ankiRevealed = false;
    ankiSelectedChoice = null;
    renderAnkiCard();
  }

  function renderAnkiCard() {
    const stage = document.getElementById('anki-stage');
    const progText = document.getElementById('anki-progress-text');
    const progFill = document.getElementById('anki-progress-fill');

    if (!ankiDeck.length) {
      progText.textContent = '0 / 0';
      progFill.style.width = '0%';
      stage.innerHTML = `
        <div class="empty-state">
          <div style="font-size:36px;">🎉</div>
          <h3>해당 조건의 문제가 없습니다</h3>
          <p class="muted">필터를 "전체 문제"로 바꾸거나 다른 토픽을 선택해 보세요.</p>
          <button id="btn-reset-anki-filter" class="btn-primary" style="margin-top:12px;">전체 문제로 보기</button>
        </div>`;
      const btn = document.getElementById('btn-reset-anki-filter');
      if (btn) btn.onclick = () => {
        document.getElementById('anki-status-filter').value = 'all';
        rebuildAnkiDeck();
      };
      return;
    }

    if (ankiIndex >= ankiDeck.length) {
      progText.textContent = `${ankiDeck.length} / ${ankiDeck.length} 완료!`;
      progFill.style.width = '100%';
      stage.innerHTML = `
        <div class="empty-state">
          <div style="font-size:40px;">🏆</div>
          <h3>현재 덱 학습을 모두 완료했습니다!</h3>
          <p class="muted">복습 일정이 Anki SM-2 알고리즘으로 자동 예약되었습니다.</p>
          <div style="display:flex;gap:10px;justify-content:center;margin-top:16px;">
            <button id="btn-deck-restart" class="btn-primary">다시 풀기</button>
            <button id="btn-deck-dashboard" class="btn-secondary">대시보드로</button>
          </div>
        </div>`;
      document.getElementById('btn-deck-restart').onclick = () => rebuildAnkiDeck();
      document.getElementById('btn-deck-dashboard').onclick = () => switchView('dashboard');
      return;
    }

    const q = ankiDeck[ankiIndex];
    const topic = TOPIC_MAP.get(q.topicId);
    const card = getCard(q.id);
    const isBm = !!userState.bookmarks[q.id];
    const hideChoices = document.getElementById('chk-hide-choices').checked;

    progText.textContent = `${ankiIndex + 1} / ${ankiDeck.length}`;
    progFill.style.width = `${Math.round(((ankiIndex + 1) / ankiDeck.length) * 100)}%`;

    let statusPill = '<span class="pill status-new">새 카드</span>';
    if (isCardWrong(q.id)) statusPill = '<span class="pill status-wrong">오답 복습</span>';
    else if (card.attempts > 0) statusPill = `<span class="pill status-due">복습 ${card.reps}회 · 간격 ${card.interval}일</span>`;

    const choicesHtml = (!hideChoices || ankiRevealed) && q.choices && q.choices.length > 0
      ? `<div class="choices-list">
          ${q.choices.map(ch => {
            let cls = 'choice-btn';
            if (ankiRevealed) {
              if (ch.num === q.answer) cls += ' correct';
              else if (ankiSelectedChoice === ch.num) cls += ' wrong';
            }
            return `
              <button class="${cls}" data-choice="${ch.num}" ${ankiRevealed ? 'disabled' : ''}>
                <span class="choice-num">${esc(ch.label || CIRCLED[ch.num] || ch.num)}</span>
                <span>${esc(ch.text)}</span>
              </button>`;
          }).join('')}
        </div>`
      : '';

    let answerSection = '';
    if (!ankiRevealed) {
      answerSection = `
        <div class="reveal-bar">
          <button id="btn-reveal-answer" class="btn-secondary">정답 및 해설 보기 (Space)</button>
        </div>`;
    } else {
      const isCorrect = ankiSelectedChoice != null && ankiSelectedChoice === q.answer;
      const bannerCls = ankiSelectedChoice == null ? 'neutral' : isCorrect ? 'correct' : 'wrong';
      const bannerMsg = ankiSelectedChoice == null
        ? `정답: ${CIRCLED[q.answer] || q.answer || '해설 참조'}`
        : isCorrect
          ? `✅ 정답입니다! (${CIRCLED[q.answer] || q.answer})`
          : `❌ 오답입니다 · 내 선택 ${CIRCLED[ankiSelectedChoice]} / 정답 ${CIRCLED[q.answer] || q.answer}`;

      const sAgain = computeNextSchedule(card, 1);
      const sHard = computeNextSchedule(card, 2);
      const sGood = computeNextSchedule(card, 3);
      const sEasy = computeNextSchedule(card, 4);
      const suggested = ankiSelectedChoice != null ? (isCorrect ? 3 : 1) : 3;

      answerSection = `
        <div class="answer-panel">
          <div class="result-banner ${bannerCls}">
            <span>${bannerMsg}</span>
            <span style="font-size:12px;opacity:0.85;">p.${q.page}</span>
          </div>
          ${q.summary ? `<div class="exp-box summary"><div class="exp-box-title">📌 요점정리</div>${highlightExplanation(q.summary)}</div>` : ''}
          ${q.explanation ? `<div class="exp-box"><div class="exp-box-title">💡 해설</div>${highlightExplanation(q.explanation)}</div>` : ''}
          ${q.extraExplanation ? `<div class="exp-box"><div class="exp-box-title">➕ 추가해설</div>${highlightExplanation(q.extraExplanation)}</div>` : ''}

          <div class="anki-rate-prompt">기억 난이도를 선택하면 Anki 간격 반복 일정에 반영됩니다</div>
          <div class="anki-rate-grid">
            <button class="rate-btn again ${suggested === 1 ? 'suggested' : ''}" data-rate="1">
              <strong>다시 (Again)</strong>
              <span>${sAgain.label} · [A]</span>
            </button>
            <button class="rate-btn hard ${suggested === 2 ? 'suggested' : ''}" data-rate="2">
              <strong>어려움 (Hard)</strong>
              <span>${sHard.label} · [S]</span>
            </button>
            <button class="rate-btn good ${suggested === 3 ? 'suggested' : ''}" data-rate="3">
              <strong>보통 (Good)</strong>
              <span>${sGood.label} · [D]</span>
            </button>
            <button class="rate-btn easy ${suggested === 4 ? 'suggested' : ''}" data-rate="4">
              <strong>쉬움 (Easy)</strong>
              <span>${sEasy.label} · [F]</span>
            </button>
          </div>
        </div>`;
    }

    stage.innerHTML = `
      <div class="anki-card">
        <div class="card-meta-row">
          <span class="pill topic">TOPIC ${esc(q.topicId)} ${topic ? esc(topic.title) : ''}</span>
          <span class="pill">문제 ${esc(q.id)}</span>
          ${q.source ? `<span class="pill exam">${esc(q.source)}</span>` : ''}
          ${statusPill}
          <button id="btn-card-bm" class="bookmark-btn ${isBm ? 'active' : ''}">${isBm ? '★ 북마크됨' : '☆ 북마크'}</button>
        </div>

        <h3 class="question-stem">${esc(q.stem)}</h3>
        ${q.passage ? `<div class="question-passage">${esc(q.passage)}</div>` : ''}
        ${choicesHtml}
        ${answerSection}

        <div class="hotkey-hint">
          단축키: <kbd>1</kbd>~<kbd>5</kbd> 보기 선택 · <kbd>Space</kbd> 해설 보기 · <kbd>A</kbd><kbd>S</kbd><kbd>D</kbd><kbd>F</kbd> 난이도 평가 · <kbd>B</kbd> 북마크
        </div>
      </div>`;

    // Bind card events
    stage.querySelectorAll('[data-choice]').forEach(btn => {
      btn.onclick = () => selectChoice(Number(btn.dataset.choice));
    });
    const revBtn = document.getElementById('btn-reveal-answer');
    if (revBtn) revBtn.onclick = () => revealAnswer();

    stage.querySelectorAll('[data-rate]').forEach(btn => {
      btn.onclick = () => rateCurrentCard(Number(btn.dataset.rate));
    });
    const bmBtn = document.getElementById('btn-card-bm');
    if (bmBtn) bmBtn.onclick = () => toggleBookmark(q.id);
  }

  function selectChoice(num) {
    if (ankiRevealed) return;
    ankiSelectedChoice = num;
    ankiRevealed = true;
    renderAnkiCard();
  }

  function revealAnswer() {
    if (ankiRevealed) return;
    ankiRevealed = true;
    renderAnkiCard();
  }

  function rateCurrentCard(rating) {
    const q = ankiDeck[ankiIndex];
    if (!q) return;
    const card = getCard(q.id);
    const next = computeNextSchedule(card, rating);

    const wasCorrect = ankiSelectedChoice != null
      ? ankiSelectedChoice === q.answer
      : rating >= 3;

    userState.cards[q.id] = {
      reps: next.reps,
      interval: next.interval,
      ease: next.ease,
      due: next.due,
      lapses: next.lapses,
      lastResult: wasCorrect,
      attempts: (card.attempts || 0) + 1,
      correct: (card.correct || 0) + (wasCorrect ? 1 : 0),
    };
    saveUserState();
    refreshAllBadges();

    // If rated Again, re-queue a few cards later in current session
    if (rating === 1 && ankiDeck.length > 1) {
      const insertAt = Math.min(ankiDeck.length, ankiIndex + 4);
      ankiDeck.splice(insertAt, 0, q);
    }

    ankiIndex += 1;
    ankiRevealed = false;
    ankiSelectedChoice = null;
    renderAnkiCard();
  }

  function toggleBookmark(qId) {
    userState.bookmarks[qId] = !userState.bookmarks[qId];
    if (!userState.bookmarks[qId]) delete userState.bookmarks[qId];
    saveUserState();
    if (currentView === 'anki') renderAnkiCard();
  }

  // Question Bank & Search
  function renderBank() {
    if (!DATA) return;
    const qStr = (document.getElementById('bank-search').value || '').trim().toLowerCase();
    const partId = document.getElementById('bank-part-filter').value;
    const exam = document.getElementById('bank-exam-filter').value;
    const status = document.getElementById('bank-status-filter').value;

    let list = DATA.questions;
    if (partId) list = list.filter(q => q.partId === partId);
    if (exam) list = list.filter(q => q.exam === exam);
    if (status === 'wrong') list = list.filter(q => isCardWrong(q.id));
    else if (status === 'bookmarked') list = list.filter(q => userState.bookmarks[q.id]);
    else if (status === 'new') list = list.filter(q => isCardNew(q.id));

    if (qStr) {
      list = list.filter(q => {
        const hay = [
          q.id, q.source, q.stem, q.passage, q.explanation, q.summary, q.extraExplanation,
          ...(q.choices || []).map(c => c.text),
          TOPIC_MAP.get(q.topicId)?.title || ''
        ].join(' ').toLowerCase();
        return hay.includes(qStr);
      });
    }

    bankFiltered = list;
    bankRenderLimit = 40;
    document.getElementById('bank-count').textContent = `${list.length.toLocaleString()}개 문제`;
    paintBankItems();
  }

  function paintBankItems() {
    const container = document.getElementById('bank-list');
    const slice = bankFiltered.slice(0, bankRenderLimit);
    if (!slice.length) {
      container.innerHTML = '<div class="empty-state"><h3>검색 결과가 없습니다</h3></div>';
      return;
    }

    container.innerHTML = slice.map(q => {
      const topic = TOPIC_MAP.get(q.topicId);
      const isBm = !!userState.bookmarks[q.id];
      return `
        <div class="bank-item" data-bank-open="${esc(q.id)}">
          <div class="card-meta-row" style="margin-bottom:6px;">
            <span class="pill topic">TOPIC ${esc(q.topicId)} ${topic ? esc(topic.title) : ''}</span>
            <span class="pill">${esc(q.id)}</span>
            ${q.source ? `<span class="pill exam">${esc(q.source)}</span>` : ''}
            ${q.answer ? `<span class="pill">정답 ${CIRCLED[q.answer] || q.answer}</span>` : ''}
            ${isBm ? '<span class="pill exam">★ 북마크</span>' : ''}
          </div>
          <div class="bank-item-stem">${esc(q.stem)}</div>
          <div class="muted" style="font-size:13px;">
            ${(q.choices || []).map(c => `${c.label || CIRCLED[c.num]} ${esc(c.text)}`).join('  /  ').slice(0, 180)}...
          </div>
        </div>`;
    }).join('') + (bankFiltered.length > bankRenderLimit
      ? `<button id="btn-bank-more" class="btn-secondary" style="width:100%;">더 보기 (${bankFiltered.length - bankRenderLimit}개 남음)</button>`
      : '');

    const moreBtn = document.getElementById('btn-bank-more');
    if (moreBtn) {
      moreBtn.onclick = () => {
        bankRenderLimit += 60;
        paintBankItems();
      };
    }
    applySearchHighlights(container, document.getElementById('bank-search')?.value || '');
  }

  // Modals & Mobile Sidebar
  function openConceptModal() {
    const q = ankiDeck[ankiIndex];
    const topicId = q ? q.topicId : currentTopicId;
    const topic = TOPIC_MAP.get(topicId);
    document.getElementById('concept-modal-title').textContent =
      topic ? `TOPIC ${topic.id} · ${topic.title}` : '개념 요약';
    document.getElementById('concept-modal-body').innerHTML = buildConceptHTML(topic);
    document.getElementById('concept-modal').classList.remove('hidden');
  }

  function closeMobileSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-backdrop').classList.add('hidden');
  }

  // Events
  function bindGlobalEvents() {
    // Sidebar nav
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.onclick = () => switchView(btn.dataset.view);
    });

    // TOC delegation
    document.getElementById('toc-tree').onclick = (e) => {
      const topicBtn = e.target.closest('[data-topic-jump]');
      if (topicBtn) {
        renderConcept(topicBtn.dataset.topicJump);
        switchView('concepts');
        return;
      }
      const partBtn = e.target.closest('[data-part-toggle]');
      if (partBtn) {
        const list = partBtn.nextElementSibling;
        if (list) list.classList.toggle('hidden');
      }
    };

    // Dashboard delegation
    document.getElementById('dashboard-parts').onclick = (e) => {
      const chip = e.target.closest('[data-open-concept]');
      if (chip) {
        renderConcept(chip.dataset.openConcept);
        switchView('concepts');
      }
    };

    document.getElementById('btn-start-due').onclick = () => {
      document.getElementById('anki-part-filter').value = '';
      populateAnkiTopics('');
      document.getElementById('anki-topic-filter').value = '';
      document.getElementById('anki-exam-filter').value = '';
      document.getElementById('anki-status-filter').value = 'due';
      rebuildAnkiDeck();
      switchView('anki');
    };

    document.getElementById('btn-start-wrong').onclick = () => {
      document.getElementById('anki-part-filter').value = '';
      populateAnkiTopics('');
      document.getElementById('anki-topic-filter').value = '';
      document.getElementById('anki-exam-filter').value = '';
      document.getElementById('anki-status-filter').value = 'wrong';
      rebuildAnkiDeck();
      switchView('anki');
    };

    // Concept controls
    document.getElementById('concept-topic-select').onchange = (e) => renderConcept(e.target.value);
    document.getElementById('btn-prev-topic').onclick = () => {
      const idx = DATA.topics.findIndex(t => t.id === currentTopicId);
      if (idx > 0) renderConcept(DATA.topics[idx - 1].id);
    };
    document.getElementById('btn-next-topic').onclick = () => {
      const idx = DATA.topics.findIndex(t => t.id === currentTopicId);
      if (idx >= 0 && idx < DATA.topics.length - 1) renderConcept(DATA.topics[idx + 1].id);
    };
    document.getElementById('btn-practice-topic').onclick = () => {
      const topic = TOPIC_MAP.get(currentTopicId);
      if (!topic) return;
      document.getElementById('anki-part-filter').value = topic.partId || '';
      populateAnkiTopics(topic.partId || '');
      document.getElementById('anki-topic-filter').value = topic.id;
      document.getElementById('anki-exam-filter').value = '';
      document.getElementById('anki-status-filter').value = 'all';
      rebuildAnkiDeck();
      switchView('anki');
    };

    // Anki filters
    document.getElementById('anki-part-filter').onchange = (e) => {
      populateAnkiTopics(e.target.value);
      rebuildAnkiDeck();
    };
    ['anki-topic-filter', 'anki-exam-filter', 'anki-status-filter', 'anki-order-filter'].forEach(id => {
      document.getElementById(id).onchange = () => rebuildAnkiDeck();
    });
    document.getElementById('chk-hide-choices').onchange = () => renderAnkiCard();
    document.getElementById('btn-open-concept-modal').onclick = openConceptModal;

    // Bank filters & delegation
    ['bank-search', 'bank-part-filter', 'bank-exam-filter', 'bank-status-filter'].forEach(id => {
      const el = document.getElementById(id);
      el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => renderBank());
    });
    document.getElementById('btn-practice-filtered').onclick = () => {
      if (!bankFiltered.length) return;
      rebuildAnkiDeck(bankFiltered);
      switchView('anki');
    };
    document.getElementById('bank-list').onclick = (e) => {
      const item = e.target.closest('[data-bank-open]');
      if (item) {
        const q = QUESTION_MAP.get(item.dataset.bankOpen);
        if (q) {
          rebuildAnkiDeck([q]);
          switchView('anki');
        }
      }
    };

    // Quick search in topbar
    const qs = document.getElementById('quick-search');
    qs.addEventListener('input', () => {
      if (currentView === 'concepts') {
        const articleEl = document.getElementById('concept-article');
        applySearchHighlights(articleEl, qs.value);
      }
    });
    qs.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        document.getElementById('bank-search').value = qs.value;
        renderBank();
        switchView('bank');
      }
    });

    // Theme & Backup
    document.getElementById('btn-theme').onclick = toggleTheme;
    document.getElementById('btn-backup').onclick = () => {
      document.getElementById('backup-modal').classList.remove('hidden');
    };
    document.getElementById('btn-export-progress').onclick = () => {
      const blob = new Blob([JSON.stringify(userState, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `management-anki-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    };
    document.getElementById('input-import-progress').onchange = (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          userState = {
            cards: parsed.cards || {},
            bookmarks: parsed.bookmarks || {},
            conceptBookmarks: parsed.conceptBookmarks || {},
          };
          saveUserState();
          refreshAllBadges();
          renderDashboard();
          alert('학습 기록을 복원했습니다!');
          document.getElementById('backup-modal').classList.add('hidden');
        } catch {
          alert('올바른 JSON 백업 파일이 아닙니다.');
        }
      };
      reader.readAsText(file);
    };
    document.getElementById('btn-reset-progress').onclick = () => {
      if (confirm('모든 Anki 학습 기록과 북마크를 초기화할까요?')) {
        userState = defaultUserState();
        saveUserState();
        refreshAllBadges();
        renderDashboard();
        rebuildAnkiDeck();
        document.getElementById('backup-modal').classList.add('hidden');
      }
    };

    // Modal close buttons
    document.getElementById('btn-close-concept-modal').onclick = () =>
      document.getElementById('concept-modal').classList.add('hidden');
    document.getElementById('btn-close-backup-modal').onclick = () =>
      document.getElementById('backup-modal').classList.add('hidden');
    document.querySelectorAll('.modal-backdrop').forEach(b => {
      b.onclick = () => b.parentElement.classList.add('hidden');
    });

    // Mobile sidebar
    document.getElementById('btn-open-sidebar').onclick = () => {
      document.getElementById('sidebar').classList.add('open');
      document.getElementById('sidebar-backdrop').classList.remove('hidden');
    };
    document.getElementById('btn-close-sidebar').onclick = closeMobileSidebar;
    document.getElementById('sidebar-backdrop').onclick = closeMobileSidebar;

    // Global keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (e.key === '/') {
        e.preventDefault();
        qs.focus();
        return;
      }
      if (e.key === 'Escape') {
        document.getElementById('concept-modal').classList.add('hidden');
        document.getElementById('backup-modal').classList.add('hidden');
        return;
      }
      if (currentView !== 'anki' || !ankiDeck[ankiIndex]) return;

      const key = e.key.toLowerCase();
      if (!ankiRevealed) {
        if (['1', '2', '3', '4', '5'].includes(key)) {
          const num = Number(key);
          if (ankiDeck[ankiIndex].choices?.some(c => c.num === num)) selectChoice(num);
        } else if (e.code === 'Space' || key === 'enter') {
          e.preventDefault();
          revealAnswer();
        }
      } else {
        if (key === 'a' || key === 'z') rateCurrentCard(1);
        else if (key === 's' || key === 'x') rateCurrentCard(2);
        else if (key === 'd' || key === 'c' || key === 'enter') rateCurrentCard(3);
        else if (key === 'f' || key === 'v') rateCurrentCard(4);
      }
      if (key === 'b') toggleBookmark(ankiDeck[ankiIndex].id);
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
