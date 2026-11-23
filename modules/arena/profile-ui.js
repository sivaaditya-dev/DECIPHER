/**
 * profile-ui.js — Player Profile & Stats Page for Lexicon Coliseum
 * Decipher Language Learning Platform
 *
 * Renders a full-page profile view showing:
 *   - Elo rating card with tier badge and progress bar to next tier
 *   - Win / Loss / Draw record
 *   - Recent 10 PvP matches with result, opponent name, Elo delta, and date
 *
 * Data is fetched from GET /api/arena/profile/:uid.
 * If Firebase is unavailable the server returns mock data — the UI renders
 * identically in both cases.
 *
 * Exports:
 *   renderProfilePage(uid, containerEl)  → Promise<void>
 *   buildProfileHTML(data)               → string  (pure, testable)
 */

import { getTierInfo, TIERS, DEFAULT_ELO } from './elo.js';

const PROFILE_API = '/api/arena/profile';

/**
 * Fetches profile data and renders it into containerEl.
 *
 * @param {string}      uid         - Firebase UID of the player to show
 * @param {HTMLElement} containerEl - Root element to render into
 * @returns {Promise<void>}
 */
export async function renderProfilePage(uid, containerEl) {
  if (!containerEl) return;
  containerEl.innerHTML = _loadingHTML();

  let data;
  try {
    const res = await fetch(`${PROFILE_API}/${encodeURIComponent(uid)}`);
    data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Profile fetch failed');
  } catch (err) {
    containerEl.innerHTML = _errorHTML(err.message);
    return;
  }

  containerEl.innerHTML = buildProfileHTML(data);
}

// ── HTML Builders (pure — no DOM side effects) ─────────────────────────────

/**
 * Builds the full profile page HTML from a profile data object.
 * Exported so tests can call it without a DOM.
 *
 * @param {Object}   data
 * @param {string}   data.displayName
 * @param {number}   data.elo
 * @param {string}   data.tier
 * @param {number}   data.wins
 * @param {number}   data.losses
 * @param {number}   [data.draws]
 * @param {Array}    [data.recentMatches]
 * @returns {string} HTML string
 */
export function buildProfileHTML(data) {
  const elo       = Number(data.elo)     || DEFAULT_ELO;
  const wins      = Number(data.wins)    || 0;
  const losses    = Number(data.losses)  || 0;
  const draws     = Number(data.draws)   || 0;
  const total     = wins + losses + draws;
  const winRate   = total > 0 ? Math.round((wins / total) * 100) : 0;
  const tierInfo  = getTierInfo(elo);
  const nextTier  = _nextTierThreshold(elo);
  const tierPct   = _tierProgressPct(elo);
  const name      = _escHtml(data.displayName || 'Anonymous Duelist');
  const matches   = Array.isArray(data.recentMatches) ? data.recentMatches : [];

  return `
<div class="profile-page" role="main" aria-label="Player profile for ${name}">

  <!-- ── Identity card ───────────────────────────────── -->
  <div class="profile-header">
    <div class="profile-avatar" aria-hidden="true">👤</div>
    <div class="profile-identity">
      <h2 class="profile-name">${name}</h2>
      <div class="profile-tier-badge tier-${tierInfo.name.toLowerCase().replace(/\s+/g, '-')}">
        ${tierInfo.icon} ${tierInfo.name}
      </div>
    </div>
  </div>

  <!-- ── Elo rating card ─────────────────────────────── -->
  <section class="profile-elo-card" aria-label="Elo rating">
    <div class="profile-elo-value">${elo}</div>
    <div class="profile-elo-label">Elo Rating</div>
    <div class="profile-tier-bar" role="progressbar"
         aria-valuenow="${tierPct}" aria-valuemin="0" aria-valuemax="100"
         aria-label="Progress to next tier: ${tierPct}%">
      <div class="profile-tier-bar-fill" style="width:${tierPct}%"></div>
    </div>
    <div class="profile-tier-next">${tierPct}% to next tier (${nextTier})</div>
  </section>

  <!-- ── Win/Loss record ─────────────────────────────── -->
  <section class="profile-record" aria-label="Match record">
    <div class="profile-stat">
      <div class="profile-stat-value profile-wins">${wins}</div>
      <div class="profile-stat-label">Wins</div>
    </div>
    <div class="profile-stat">
      <div class="profile-stat-value profile-losses">${losses}</div>
      <div class="profile-stat-label">Losses</div>
    </div>
    <div class="profile-stat">
      <div class="profile-stat-value">${draws}</div>
      <div class="profile-stat-label">Draws</div>
    </div>
    <div class="profile-stat">
      <div class="profile-stat-value">${winRate}%</div>
      <div class="profile-stat-label">Win Rate</div>
    </div>
  </section>

  <!-- ── Recent matches ──────────────────────────────── -->
  <section class="profile-matches" aria-label="Recent matches">
    <h3 class="profile-section-title">Recent Matches</h3>
    ${matches.length === 0
      ? '<p class="profile-no-matches">No matches recorded yet. Play your first PvP duel!</p>'
      : `<div class="profile-match-list" role="list">
           ${matches.slice(0, 10).map(_matchRowHTML).join('')}
         </div>`
    }
  </section>

</div>`;
}

// ── Private helpers ────────────────────────────────────────────────────────

/**
 * @param {Object} match
 * @param {string} match.result      - 'win' | 'loss' | 'draw'
 * @param {string} match.opponentName
 * @param {number} match.eloDelta    - Positive = gained, negative = lost
 * @param {string|number} match.date - ISO string or timestamp
 */
function _matchRowHTML(match) {
  const result    = match.result || 'draw';
  const opponent  = _escHtml(match.opponentName || 'Unknown');
  const delta     = Number(match.eloDelta) || 0;
  const deltaStr  = delta >= 0 ? `+${delta}` : `${delta}`;
  const deltaClass = delta > 0 ? 'elo-gain' : delta < 0 ? 'elo-loss' : 'elo-draw';
  const badge = { win: '🏆 Win', loss: '💀 Loss', draw: '🤝 Draw' }[result] || result;
  const badgeClass = `match-${result}`;
  const dateStr = _formatDate(match.date);

  return `
  <div class="profile-match-row" role="listitem">
    <span class="match-badge ${badgeClass}">${badge}</span>
    <span class="match-opponent">vs ${opponent}</span>
    <span class="match-elo-delta ${deltaClass}">${deltaStr}</span>
    <span class="match-date">${dateStr}</span>
  </div>`;
}

function _loadingHTML() {
  return `<div class="profile-loading" aria-live="polite" aria-busy="true">
    <span class="profile-spinner" aria-hidden="true">⏳</span>
    Loading profile...
  </div>`;
}

function _errorHTML(msg) {
  return `<div class="profile-error" role="alert">
    ⚠️ Could not load profile: ${_escHtml(msg || 'Unknown error')}
  </div>`;
}

/** Returns the Elo threshold label for the next tier above current elo (via elo.js). */
function _nextTierThreshold(elo) {
  const info = getTierInfo(elo);
  if (!info.nextTier) return 'MAX';
  const next = TIERS.find(t => t.name === info.nextTier);
  return next ? `${next.min} Elo (${info.nextTier})` : 'MAX';
}

/** Returns percentage progress within the current tier band (via elo.js). */
function _tierProgressPct(elo) {
  const info = getTierInfo(elo);
  if (!info.nextTier || info.max === Infinity) return 100;
  const span = Math.max(1, (info.max + 1) - info.min);
  return Math.min(100, Math.max(0, Math.round(((elo - info.min) / span) * 100)));
}

function _formatDate(raw) {
  if (!raw) return '—';
  try {
    const d = new Date(raw);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch (_) {
    return '—';
  }
}

function _escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
