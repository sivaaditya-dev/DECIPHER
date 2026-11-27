.. _profile:

🎖️ Player Profile & Arena Stats
================================

This chapter documents the **Player Profile & Coliseum Stats** layer added in
Week 3 (``v1.3.0-alpha.3``), displaying PvP Elo progression, rank badges,
win/loss records, and recent duel history.

.. contents:: Contents
   :depth: 2
   :local:

---

Overview
--------

The Coliseum Profile UI (``modules/arena/profile-ui.js``) provides both:

* **Pure HTML renderer** — ``buildProfileHTML(data)`` generates an accessible,
  responsive summary without side effects.
* **Async fetcher** — ``renderProfilePage(uid, containerEl)`` queries
  ``GET /api/arena/profile/:uid`` and renders loading, error, or full stats views.

It is mounted in two places:

1. Inside the Coliseum lobby via the **🎖️ My Stats** tab (`coliseum-ui.js`).
2. Inside the global user profile view (`modules/profile.js`) under **⚔️ Coliseum PvP Stats**.

---

API Endpoint
------------

``GET /api/arena/profile/:uid``

**Response Schema:**

.. code-block:: json

   {
     "uid": "user_abc",
     "displayName": "LexiconAce",
     "elo": 1465,
     "tier": "Gold",
     "wins": 12,
     "losses": 4,
     "draws": 0,
     "recentMatches": [
       {
         "result": "win",
         "opponentName": "ScholarX",
         "eloDelta": 18,
         "date": "2026-11-24T14:22:00.000Z"
       }
     ]
   }

When Firebase Firestore is disconnected, the endpoint gracefully degrades and
returns default duelist profile data (``elo: 1200``, ``tier: "Silver"``,
``mock: true``) so local development and automated test suites continue working.

---

Tier Progress Calculation
-------------------------

Tier bounds come directly from ``modules/arena/elo.js`` (`TIERS` and
``getTierInfo``):

.. list-table::
   :header-rows: 1
   :widths: 20 20 60

   * - Tier
     - Min Elo
     - Progress Bar Behaviour
   * - Bronze
     - 0
     - Tracks progress toward Silver (1200)
   * - Silver
     - 1200
     - Tracks progress toward Gold (1400)
   * - Gold
     - 1400
     - Tracks progress toward Platinum (1600)
   * - Platinum
     - 1600
     - Tracks progress toward Diamond (1800)
   * - Diamond
     - 1800
     - Tracks progress toward Grandmaster (2000)
   * - Grandmaster
     - 2000+
     - Progress bar stays at 100% (``MAX``)
