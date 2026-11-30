/* Reading statistics page. */
import { ipc } from './ipc.js';
import { sanitizeAppHtml } from './safe-html.js';
import { formatTime } from './pages.js';

async function renderStats(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = `<div class="page-title">Reading Stats</div>`;
  container.appendChild(header);

  const stats = await ipc.dbGetStats();
  let activity = [];
  try {
    activity = await ipc.dbGetReadingActivity(7);
  } catch (e) {
    /* chart stays empty */
  }

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const countUp = (el, target, format) => {
    const fmt = format || ((v) => Math.round(v).toLocaleString());
    if (reduceMotion || !isFinite(target)) {
      el.textContent = fmt(target);
      return;
    }
    const dur = 900;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = fmt(target * eased);
      if (t < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  const icon = (paths) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const icons = {
    books: icon(
      '<path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/>'
    ),
    reading: icon('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
    finished: icon('<path d="M20 6L9 17l-5-5"/>'),
    fav: icon(
      '<path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/>'
    ),
    time: icon('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
    quotes: icon(
      '<path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V21z"/>' +
        '<path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3z"/>'
    ),
    notes: icon(
      '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>'
    ),
    shelfs: icon(
      '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>'
    )
  };

  const page = document.createElement('div');
  page.className = 'stats-page';

  const makeSection = (title) => {
    const s = document.createElement('div');
    s.className = 'stats-section';
    const t = document.createElement('div');
    t.className = 'stats-section-title';
    t.textContent = title;
    s.appendChild(t);
    page.appendChild(s);
    return s;
  };
  const makeCard = (svg, label) => {
    const card = document.createElement('div');
    card.className = 'stat-card';
    card.innerHTML = sanitizeAppHtml(
      `<div class="stat-icon">${svg}</div><div class="stat-value">0</div><div class="stat-label"></div>`
    );
    card.querySelector('.stat-label').textContent = label;
    return card;
  };

  // ===== Library group =====
  const library = makeSection('Library');
  const libGrid = document.createElement('div');
  libGrid.className = 'stats-grid';

  const libCards = [
    { icon: icons.books, label: 'Total Books', value: stats.totalBooks },
    { icon: icons.reading, label: 'Currently Reading', value: stats.totalReading },
    { icon: icons.finished, label: 'Finished', value: stats.totalFinished },
    { icon: icons.fav, label: 'Favourites', value: stats.totalFavourites }
  ];
  for (const c of libCards) {
    const card = makeCard(c.icon, c.label);
    libGrid.appendChild(card);
    countUp(card.querySelector('.stat-value'), c.value);
  }

  // Progress ring: finished vs total
  const total = stats.totalBooks || 0;
  const finished = Math.min(stats.totalFinished || 0, total);
  const C = 2 * Math.PI * 40; // r=40 in a 100-unit viewBox
  const ringCard = document.createElement('div');
  ringCard.className = 'stat-card ring-card';
  ringCard.innerHTML = sanitizeAppHtml(`
    <div class="progress-ring">
      <svg width="92" height="92" viewBox="0 0 100 100">
        <circle class="ring-bg" cx="50" cy="50" r="40" fill="none" stroke-width="8"/>
        <circle class="ring-fg" cx="50" cy="50" r="40" fill="none" stroke-width="8" stroke-linecap="round"
          stroke-dasharray="${C}" stroke-dashoffset="${C}"/>
      </svg>
      <div class="ring-center">0/${total}</div>
    </div>
    <div class="stat-label"></div>`);
  ringCard.querySelector('.stat-label').textContent = 'Finished vs Total';
  libGrid.appendChild(ringCard);
  const ringFg = ringCard.querySelector('.ring-fg');
  const ringCenter = ringCard.querySelector('.ring-center');
  const targetOffset = total ? C * (1 - finished / total) : C;
  if (reduceMotion || !total) {
    /** @type {HTMLElement} */ (ringFg).style.strokeDashoffset = String(targetOffset);
    ringCenter.textContent = `${finished}/${total}`;
  } else {
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / 900);
      const eased = 1 - Math.pow(1 - t, 3);
      /** @type {HTMLElement} */ (ringFg).style.strokeDashoffset = String(
        C * (1 - (finished / total) * eased)
      );
      ringCenter.textContent = `${Math.round(finished * eased)}/${total}`;
      if (t < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  library.appendChild(libGrid);

  // ===== Activity group =====
  const activitySection = makeSection('Activity');
  const actGrid = document.createElement('div');
  actGrid.className = 'stats-grid';

  const actCards = [
    {
      icon: icons.time,
      label: 'Total Reading Time',
      value: stats.totalTimeSeconds,
      fmt: (v) => formatTime(Math.round(v))
    },
    { icon: icons.quotes, label: 'Quotes', value: stats.totalQuotes },
    { icon: icons.notes, label: 'Highlights & Notes', value: stats.totalAnnotations },
    { icon: icons.shelfs, label: 'Shelves', value: stats.totalShelfs }
  ];
  for (const c of actCards) {
    const card = makeCard(c.icon, c.label);
    actGrid.appendChild(card);
    countUp(card.querySelector('.stat-value'), c.value, c.fmt);
  }
  activitySection.appendChild(actGrid);

  // 7-day reading activity chart (local-timezone day buckets)
  const chart = document.createElement('div');
  chart.className = 'activity-chart';
  const maxSeconds = Math.max(1, ...activity.map((a) => a.seconds));
  for (const day of activity) {
    const col = document.createElement('div');
    col.className = 'activity-col';
    const bar = document.createElement('div');
    bar.className = 'activity-bar';
    const frac = day.seconds / maxSeconds;
    bar.style.height = (reduceMotion ? frac * 100 : 0) + '%';
    if (!reduceMotion)
      requestAnimationFrame(() => {
        bar.style.height = frac * 100 + '%';
      });
    bar.title = `${day.label}: ${formatTime(day.seconds)}`;
    bar.style.transition = 'height 0.8s ease';
    const lbl = document.createElement('div');
    lbl.className = 'activity-day';
    lbl.textContent = day.label;
    col.appendChild(bar);
    col.appendChild(lbl);
    chart.appendChild(col);
  }
  activitySection.appendChild(chart);

  container.appendChild(page);
}

export { renderStats };
