# DECIPHER — Changelog

All notable changes to the DECIPHER platform are documented in this file.  
Format adheres to [Keep a Changelog](https://keepachangelog.com) and adheres to [Conventional Commits](https://www.conventionalcommits.org).

---

## [1.3.0-alpha.3] — 2026-11-29 — Lexicon Coliseum: Week 3 Turn Timer, Profile & Hardening

Week 3 of the Coliseum sprint adds a synchronized **45-second PvP turn timer**,
carries the **SRS due-card Arsenal bonus** into live PvP matches, introduces
a dedicated **Player Profile & Arena Stats** view, hardens server memory
lifecycles, and makes the entire Coliseum responsive on mobile devices.

### 🌟 Key Feature Highlights

#### 1. ⏱️ Synchronized 45-Second PvP Turn Timer (Nov 22, Nov 24, Nov 27)
- Reusable countdown timer module emitting `tick` and `expire` events with leak-free cleanup (`modules/arena/pvp-timer.js`), backed by **20 deterministic fake-timer unit tests** (`tests/arena-timer.test.js`).
- Authoritative server-side turn clock via `POST /api/arena/room/:code/timer/start` and `GET /api/arena/room/:code/timer/status`, broadcasting live 1-second `timer` SSE frames (`server.js`).
- Animated turn timer bar in the PvP HUD (`modules/arena/pvp-ui.js`, `styles.css`) and automatic **5 HP fumble penalty** + input lock on turn expiration (`modules/arena/coliseum-ui.js`).

#### 2. ⭐ SRS Arsenal Bonus & Anti-Cheat Claim Cap in PvP (Nov 23)
- `PvPClient.sendAction()` transmits `isSRSdue` flags when deploying due SM-2 deck words (`modules/arena/pvp-client.js`, `modules/arena/coliseum-ui.js`).
- Server applies the **1.35× damage and pull-weight multiplier** (`SRS_BONUS_MULTIPLIER`) while enforcing `MAX_SRS_CLAIMS_PER_MATCH = 20` (`modules/arena/anti-cheat.js`, `server.js`).

#### 3. 🎖️ Player Profile & Arena Match History (Nov 23, Nov 24)
- Pure HTML builder and async loader displaying Elo rating card, tier progress bar, Win/Loss/Draw record, and last 10 PvP matches (`modules/arena/profile-ui.js`).
- `GET /api/arena/profile/:uid` endpoint querying Firestore `pvp_ratings` and `pvp_matches` with graceful fallback when offline (`server.js`).
- Mounted in both Coliseum's **🎖️ My Stats** tab (`coliseum-ui.js`) and the global Profile view (`modules/profile.js`, `index.html`).

#### 4. 🚀 Performance & Memory Hardening (Nov 25)
- Periodic stale-room garbage collection (`startRoomGC`, `stopRoomGC`, `getRoomCount`) evicting idle non-active rooms after 30 minutes (`modules/arena/matchmaking.js`), verified by **15 fake-timer GC unit tests** (`tests/arena-gc.test.js`).
- Immediate `pvpRateMap` and `pvpSrsClaims` cleanup via `_clearArenaRateState()` upon match completion (`server.js`).
- Hard per-room SSE connection limit (`MAX_SSE_PER_ROOM = 2`) returning HTTP `429` for excess streams (`server.js`).

#### 5. 📱 Mobile-First Coliseum & Documentation (Nov 26–29)
- Full `@media (max-width: 768px)` responsive layout covering Coliseum tabs, Lobby cards, stacked PvP HUD, Leaderboard ellipsis truncation, and 44px touch targets (`styles.css`).
- New Sphinx **Profile & Stats** chapter (`docs/source/profile.rst`), updated PvP documentation (`docs/source/pvp.rst`), clean HTML rebuild, and **435 passing tests** across 21 suites.

---

## [1.3.0-alpha.2] — 2026-11-21 — Lexicon Coliseum: Week 2 PvP Networking & Elo

Week 2 of the Coliseum sprint adds a complete real-time **Player vs Player** layer
on top of the Week 1 Iron Chain engine, using Server-Sent Events for sub-50ms
game state sync and Chess-style Elo ratings persisted to Firebase Firestore.

### 🌟 Key Feature Highlights

#### 1. 🧮 Chess-Style Elo Rating Engine (Nov 15)
- Full FIDE Elo implementation with variable K-factor (K=32 below 2100, K=16 for elite) (`modules/arena/elo.js`).
- Six-tier division system: Bronze → Silver → Gold → Platinum → Diamond → Grandmaster.
- 55 unit tests covering all tier boundaries, edge cases, and invalid inputs (`tests/arena-elo.test.js`).

#### 2. 🔗 Room-Code Matchmaking Session Manager (Nov 16)
- Deterministic 4-character room code generator using unambiguous character set (no I/O/0/1) (`modules/arena/matchmaking.js`).
- Private Duel room lifecycle: `waiting → ready → active → finished` with 5-minute auto-expiry.
- Quick Match queue with Elo-proximity pairing (±200 points) and 30-second fallback relaxation.
- 33 unit tests for room creation, join validation, queue pairing, and edge cases (`tests/arena-matchmaking.test.js`).

#### 3. 📡 Real-Time SSE Server Routes (Nov 17)
- Zero-dependency Server-Sent Events layer integrated into existing `server.js`.
- `GET /api/arena/room/:code/stream` and `GET /api/arena/queue/stream` — persistent SSE streams with 25s heartbeat.
- `POST /api/arena/room` / `POST /api/arena/room/:code/join` / `POST /api/arena/room/:code/action` — room lifecycle and live word sync endpoints.
- `POST /api/arena/queue` / `POST /api/arena/queue/leave` with instant pairing and SSE waiting notification.

#### 4. 🌐 Browser PvP Client & Playable Duel HUD (Nov 18)
- `PvPClient` class managing room and queue EventSource lifecycles, typed event dispatch, and exponential backoff reconnection (1s→2s→4s→30s max) (`modules/arena/pvp-client.js`), verified by 8 unit tests (`tests/arena-pvp-client.test.js`).
- Quick Match + Private Duel lobby UI with room code copy button, join input, queue status indicator, and live HP/connection HUD overlay (`modules/arena/pvp-ui.js`).
- Three-tab Coliseum lobby (**vs AI**, **vs Player**, **Leaderboard**) and full live PvP Iron Chain match wiring (`modules/arena/coliseum-ui.js`).

#### 5. 🛡️ Server-Side Anti-Cheat & Firestore Elo Persistence (Nov 19)
- Six-rule input validator running server-side on every word action: rate limit, length, character whitelist, duplicate detection, and configurable letter-chain enforcement (`modules/arena/anti-cheat.js`), verified by 11 unit tests (`tests/arena-anti-cheat.test.js`).
- `GET /api/arena/leaderboard/pvp` and `POST /api/arena/match/end` with atomic Firestore batch commits and input sanitization, covered by 5 route tests (`tests/arena-routes.test.js`).

#### 6. 🏆 Dual Leaderboard Panel & Trophy Modal Elo Delta (Nov 20)
- Tabbed leaderboard showing **vs AI** and **vs Player** (Elo rankings with tier icons and W/L record) side by side (`modules/arena/leaderboard-ui.js`).
- Trophy modal extended to show Elo delta and tier badge after PvP matches (`modules/arena/trophy-modal.js`).
- Full PvP CSS: lobby cards, room code display, HP overlay, connection status pills, leaderboard rows, Elo delta badge (`styles.css`).

#### 7. 📖 Sphinx Documentation & Release (Nov 21)
- Complete PvP architecture chapter with SSE protocol table, REST endpoint reference, Elo formula in LaTeX, matchmaking flow, and Firestore data model (`docs/source/pvp.rst`).
- Sphinx HTML documentation rebuilt cleanly (`docs/source/conf.py` bumped to `1.3.0-alpha.2`).
- 112 new unit & route tests bringing total verified suite to **400 passing tests** across 19 suites.

---

## [1.3.0-alpha.1] — 2026-11-14 — Lexicon Coliseum: Week 1 Arena Engine & The Iron Chain

Week 1 of the December production sprint introduces **The Lexicon Coliseum**, replacing the static Daily Challenge with an active, real-time 1v1 linguistic tug-of-war battle arena:

### 🌟 Key Feature Highlights

#### 1. ⚔️ The Iron Chain 1v1 Engine (Nov 10)
- 60fps `requestAnimationFrame` physics loop managing chain tension, tug force, and sudden-death timers (`modules/arena/iron-chain.js`).
- Dynamic momentum decay gently recentering the tension line over time to prevent stalling.
- Rapid 3-word combo system with screen-shake effects and tension bonus multipliers.

#### 2. 📊 CEFR Lexical Weight Scoring Engine (Nov 09)
- Comprehensive CEFR vocabulary bank containing 360 curated entries across A1–C2 tiers (`modules/arena/cefr-bank.js`).
- Lexical weight evaluation assigning 10kg (A1) to 500kg (C2) pull forces with negative penalties for filler words (`modules/arena/lexical-weight.js`).
- Spaced Repetition (SM-2) bonus multiplier (1.5×) for words actively due in the user's review deck.

#### 3. 🤖 AI Bot Archetypes with Human-Like Timing (Nov 11)
- Simulated opponent controller with three distinct bot archetypes: Rookie (A1/A2), Scholar (B1/B2), and Grand Inquisitor (C1/C2) (`modules/arena/bot-controller.js`).
- Human-like typing jitter, miss-rate variance, and fatigue curves.

#### 4. 🎨 Cyberpunk Dark-Mode Arena HUD & Trophy Modal (Nov 12, Nov 14)
- Canvas-based SVG tension rope visualizer with real-time spark particle physics and glow anchors (`modules/arena/coliseum-ui.js`).
- Arsenal word panel with real-time deployment status glow indicators.
- Victory and defeat modals featuring contextual commentary from the Savage Arbiter (`modules/arena/trophy-modal.js`).

#### 5. 🔊 Procedural Web Audio SFX Engine (Nov 13)
- Pure Web Audio API synthesized sound effects: chain clanks, combo chimes, critical hit pings, and heartbeat tension (`modules/arena/audio-sfx.js`).

#### 6. 🧪 Comprehensive Test Suite (Nov 14)
- 82 automated unit tests across LexicalWeight, Iron Chain physics, and Bot Controller (`tests/arena-*.test.js`), bringing total passing test suite count to 288 tests.

---

## [1.2.0] — 2026-11-07 — Spaced Repetition, Offline Sync, Resilience, Security & CI/CD Sprint

The November 2026 production sprint executed a 12-day development cycle across 30 production commits, upgrading DECIPHER to an enterprise-grade AI vocabulary learning platform.

### 🌟 Key Feature Highlights

#### 1. 🧠 SuperMemo SM-2 Spaced Repetition & Retention Analytics (Oct 28, Oct 31, Nov 03)
- Implemented SuperMemo SM-2 interval and ease-factor calculation engine with minimum $EF \ge 1.3$ bound (`modules/srs.js`).
- Local review queue manager with due date tracking, overdue sorting, and mature card classification.
- Weak Words drill room with automatic mistake taxonomy classification (`spelling_typo`, `near_miss`, `confused_definition`) and graduation threshold.
- Ebbinghaus retention curve generator ($R = e^{-t/S}$) and rolling 7-day learning velocity calculations (`modules/analytics.js`).
- Interactive pure-SVG retention curve chart and mastery breakdown cards in Studio view.

#### 2. 📶 Offline PWA & IndexedDB Persistence (Nov 01)
- Added `IndexedDBStorageAdapter` (`modules/storage-idb.js`) supporting persistent local vocabulary decks with automatic in-memory fallback for non-browser runtimes.
- Service worker background sync queue (`sw.js`, `modules/pwa.js`) enabling offline review queuing and automatic online synchronization.

#### 3. ⚡ Gemini 2.5 Flash API Resilience & Schema Fallback Parser (Nov 04)
- Exponential backoff retry handler with full randomized jitter (`api/gemini-resilience.js`), recovering gracefully from HTTP 429 and 503 transient errors.
- Schema fallback parser stripping markdown code fences, repairing trailing commas, and applying resilient vocabulary schema defaults.

#### 4. 🛡️ Server Security, Request Validation Middleware & Rate-Limit Telemetry (Oct 27, Nov 05)
- DOMPurify-based XSS sanitizer for AI output rendering (`modules/sanitizer.js`).
- Centralized request body validation middleware (`server.js`) enforcing strict type and length schemas across all API endpoints.
- RFC-compliant rate-limiting telemetry headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`) and hardened HTTP security headers.

#### 5. 📤 Multi-Format Export Suite (Oct 29)
- Anki cloze-deletion formatter (`{{c1::word::hint}}`) with custom dark CSS card templates (`modules/export-suite.js`).
- Notion and Quizlet-compatible Markdown table and TSV generators.

#### 6. 🎙️ Web Audio Studio & Phonetics Engine (Oct 30)
- Real-time Web Audio API frequency visualizer canvas with HiDPI display scaling (`modules/audio-studio.js`).
- Phonetic IPA syllable breakdown and primary/secondary stress indicators.

#### 7. ♿ Keyboard Shortcuts & Accessibility Suite (Nov 02)
- Comprehensive chord navigation (`g+h`, `g+s`, `g+l`, `g+p`, `g+c`) and hotkey mapping (`?`, `Ctrl+Shift+F`, etc.) via `modules/shortcuts.js`.
- Full keyboard operability for Quiz (`1-4`, `Enter`) and 3D Flashcards (`Space`, `1-4`, arrow keys).
- WCAG 2.1 AA ARIA live region announcer (`#a11yLiveAnnouncer`) and luminous `:focus-visible` focus rings.

#### 8. 🤖 CI/CD Automation, Sphinx Documentation & Quality Assurance (Nov 06, Nov 07)
- Multi-version Node.js matrix test workflow on GitHub Actions (`.github/workflows/ci.yml`).
- Automated security audit step (`npm audit --audit-level=high`).
- Comprehensive Sphinx 9.1 documentation suite (`docs/source/`) featuring architecture, SM-2 engine, and accessibility guides.
- Extensive unit and integration test expansion achieving 220+ passing tests with zero regressions.

---

### 📋 Complete 30-Commit Sprint Index

| # | Timestamp (+0530) | Type | Scope | Description | Affected Files |
|---|-------------------|------|-------|-------------|----------------|
| 1 | 2026-10-27T11:00:00+05:30 | `chore` | `git` | ignore playwright test artifacts and clean tracked test cache | `.gitignore`, `test-results/` |
| 2 | 2026-10-27T16:30:00+05:30 | `feat` | `security` | implement DOMPurify-based HTML and markdown sanitizer for AI outputs | `modules/sanitizer.js`, `main.js` |
| 3 | 2026-10-28T10:15:00+05:30 | `feat` | `srs` | implement SuperMemo SM-2 interval and ease-factor calculation engine | `modules/srs.js` |
| 4 | 2026-10-28T14:30:00+05:30 | `feat` | `srs` | add local review queue manager with due date tracking | `modules/srs.js` |
| 5 | 2026-10-28T18:00:00+05:30 | `test` | `srs` | add comprehensive unit test suite for SM-2 interval transitions | `tests/srs.test.js` |
| 6 | 2026-10-29T11:30:00+05:30 | `feat` | `export` | add Anki cloze-deletion and custom CSS deck export formatting | `modules/export-suite.js` |
| 7 | 2026-10-29T16:00:00+05:30 | `feat` | `export` | add Notion and Quizlet-compatible Markdown table generator | `modules/export-suite.js` |
| 8 | 2026-10-30T10:00:00+05:30 | `feat` | `audio` | add real-time Web Audio API frequency visualizer canvas | `modules/audio-studio.js` |
| 9 | 2026-10-30T14:15:00+05:30 | `feat` | `audio` | add phonetic IPA syllable breakdown and stress indicator | `modules/audio-studio.js` |
| 10 | 2026-10-30T17:45:00+05:30 | `test` | `audio` | add audio studio browser compatibility and fallback tests | `tests/audio.test.js` |
| 11 | 2026-11-01T11:00:00+05:30 | `feat` | `drill` | add dedicated Weak Words review queue with failure analytics | `modules/drill.js` |
| 12 | 2026-10-31T16:00:00+05:30 | `feat` | `ui` | add Drill Room interactive practice card component in Studio view | `modules/drill.js`, `index.html`, `styles.css` |
| 13 | 2026-11-01T10:30:00+05:30 | `feat` | `pwa` | implement IndexedDB storage adapter for offline vocabulary decks | `modules/storage-idb.js`, `modules/pwa.js` |
| 14 | 2026-11-01T14:30:00+05:30 | `feat` | `pwa` | add service worker background sync queue for offline study progress | `sw.js`, `modules/pwa.js` |
| 15 | 2026-11-01T18:00:00+05:30 | `test` | `pwa` | add unit tests for IndexedDB CRUD operations and offline fallbacks | `tests/pwa-idb.test.js` |
| 16 | 2026-11-02T11:00:00+05:30 | `feat` | `a11y` | add full keyboard shortcut mapping for Quiz and Flashcards | `modules/shortcuts.js`, `modules/quiz.js`, `modules/flashcards.js` |
| 17 | 2026-11-02T16:30:00+05:30 | `feat` | `a11y` | add ARIA live regions and high-contrast focus rings for screen readers | `index.html`, `styles.css` |
| 18 | 2026-11-03T10:15:00+05:30 | `feat` | `analytics` | add retention rate curve and daily learning velocity calculations | `modules/analytics.js` |
| 19 | 2026-11-03T14:30:00+05:30 | `feat` | `ui` | add interactive visual progress charts and retention breakdown card | `modules/analytics.js`, `styles.css` |
| 20 | 2026-11-03T18:00:00+05:30 | `test` | `analytics` | add unit tests for learning velocity and retention calculations | `tests/analytics.test.js` |
| 21 | 2026-11-04T10:30:00+05:30 | `feat` | `api` | add exponential backoff retry handler with jitter for Gemini API calls | `api/gemini-resilience.js` |
| 22 | 2026-11-04T14:45:00+05:30 | `feat` | `api` | add structured schema fallback parser for non-standard Gemini responses | `api/gemini-resilience.js`, `server.js` |
| 23 | 2026-11-04T18:15:00+05:30 | `test` | `api` | add mock unit tests for Gemini API retry mechanism and payload parsing | `tests/gemini-resilience.test.js` |
| 24 | 2026-11-05T11:00:00+05:30 | `feat` | `security` | implement strict request body validation middleware for all API routes | `server.js` |
| 25 | 2026-11-05T16:30:00+05:30 | `feat` | `security` | add security headers and rate-limit telemetry headers | `server.js` |
| 26 | 2026-11-06T11:00:00+05:30 | `test` | `unit` | add comprehensive unit tests for request validation middleware | `tests/validation.test.js` |
| 27 | 2026-11-06T16:30:00+05:30 | `test` | `integration` | add end-to-end integration tests for offline-to-online sync flow | `tests/offline-sync.test.js`, `server.js` |
| 28 | 2026-11-07T10:15:00+05:30 | `ci` | `ci` | add GitHub Actions workflow for automated test, lint, and security audit (.github/workflows/ci.yml) | `.github/workflows/ci.yml` |
| 29 | 2026-11-07T14:00:00+05:30 | `docs` | `docs` | update Sphinx documentation with architecture, SM-2 engine, and a11y guides | `docs/source/`, `docs/build/html/` |
| 30 | 2026-11-07T17:30:00+05:30 | `chore` | `release` | bump version to v1.2.0 and update CHANGELOG with Nov feature sprint | `package.json`, `CHANGELOG.md`, `docs/source/conf.py` |

---

## [1.1.0] — 2026-10-26 — Studio & Intelligence Upgrade
- Added Command Palette (`modules/palette.js`), Audio Pronunciation Studio (`modules/audio-studio.js`), 3D Flashcards SRS (`modules/flashcards.js`), RSVP Speed Reader (`modules/speed-reader.js`), Zen Focus Room (`modules/zen-focus.js`), Trophy gamification (`modules/trophies.js`), and CEFR Vocabulary Filter (`modules/vocab-indexer.js`).

## [1.0.0] — 2026-08-23 — Initial Release
- Core AI vocabulary learning application with Gemini 2.5 Flash, Firebase authentication, and Web Speech API.
