# AnkiClone

A lightweight, zero-dependency, offline-first personal flashcard Progressive Web App (PWA) for foreign-language vocabulary learning.

- **Frontend:** Vanilla HTML, CSS, ES-module JavaScript
- **Storage:** Local IndexedDB (no backend, no accounts, no cloud database)
- **Offline:** Service Worker (`./sw.js`) + Web App Manifest (`./manifest.webmanifest`)
- **Portability:** Full, versioned JSON backup & atomic restore + UTF-8 CSV/TSV import & export
- **Anki conversion:** Built-in Anki plain-text (`.txt`) importer, plus separate `.apkg` converters (`converter.html` and `tools/convert_apkg.mjs`)

## Install on iPhone (Safari)

1. Open the hosted site (GitHub Pages / Cloudflare Pages over HTTPS) in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Launch **AnkiClone** from your Home Screen.
4. Once loaded, the app runs completely offline.

> **Important:** iOS may reclaim browser-managed storage under extreme storage pressure. Use **Settings → Export Full Backup (.json)** regularly and save copies to iCloud Drive / Files / your computer.

## Scheduling: Deterministic 5-Button Interval Ladder

Every card stays on a customizable ascending interval ladder forever (no FSRS, no SM-2, no ease factors):

Default ladder: `1m, 10m, 1h, 1d, 3d, 7d, 14d, 30d, 90d, 180d, 365d`

Strict millisecond timestamps are used for every interval (`1d` = exact 24 hours = `86,400,000 ms`).

During review, **5 buttons** move the card's stage index (clamped between `0` and the final stage; there is no reset-to-0 button):

| Button | Shortcut | Stage change |
|---|---|---|
| `-2` | `1` | 2 steps back |
| `-1` | `2` | 1 step back |
| `Stay` | `3` | Repeat current stage |
| `+1` | `4` | 1 step forward |
| `+2` | `5` | 2 steps forward |

### Queue priority & new-card limit

1. All pending due cards (`status === "learning"` and `dueAt <= now`) are always shown first, earliest due first.
2. Only once 0 due cards remain, unseen new cards are introduced up to the daily new-card limit (global default `20/day`, optionally overridden per deck).
3. You can explicitly unlock `+10` more new cards from the session-complete screen at any time.

## Backup Format (JSON Schema v1)

```json
{
  "app": "ankiclone",
  "schemaVersion": 1,
  "exportedAt": 1766700000000,
  "settings": {
    "intervals": [60000, 600000, 3600000, 86400000],
    "dailyNewLimit": 20,
    "theme": "system",
    "lastBackupAt": 1766700000000,
    "backupReminderDays": 14
  },
  "decks": [
    {
      "id": "deck_...",
      "name": "Japanese Core",
      "description": "",
      "dailyNewLimit": null,
      "newIntroducedDate": "2026-12-25",
      "newIntroducedCount": 5,
      "createdAt": 1766700000000,
      "updatedAt": 1766700000000
    }
  ],
  "cards": [
    {
      "id": "card_...",
      "deckId": "deck_...",
      "front": "こんにちは",
      "back": "Hello",
      "status": "learning",
      "stage": 3,
      "dueAt": 1766786400000,
      "reps": 4,
      "lapses": 0,
      "lastReviewedAt": 1766700000000,
      "createdAt": 1766690000000,
      "updatedAt": 1766700000000
    }
  ],
  "reviews": [
    {
      "id": "rev_...",
      "cardId": "card_...",
      "deckId": "deck_...",
      "reviewedAt": 1766700000000,
      "delta": 1,
      "fromStatus": "learning",
      "fromStage": 2,
      "toStage": 3,
      "intervalMs": 86400000,
      "dueAt": 1766786400000
    }
  ]
}
```

Restoring validates the entire file before touching IndexedDB, then replaces all stores in a single atomic `readwrite` transaction.

## Converting Anki Decks

1. **Plain-text export (recommended offline path):** In Anki, export notes as **Notes in Plain Text (.txt)** and import directly inside **Import** in AnkiClone. Headers (`#separator`, `#html`), `[sound:...]` tags, `<br>`/`<div>`, and HTML entities are handled automatically.
2. **Browser `.apkg` converter (`./converter.html`):** Standalone page kept outside the core PWA & service worker cache. Supports `.anki2`, `.anki21`, and Zstandard `.anki21b` packages locally in your browser (loads `fflate`, `fzstd`, and `sql.js` from jsDelivr CDN once). Optionally maps existing Anki review intervals onto your ladder stages.
3. **Node.js CLI converter (`tools/convert_apkg.mjs`):** Zero-dependency CLI using Node.js 26's built-in `node:sqlite` + `node:zlib` for classic `.apkg` files:

```bash
node tools/convert_apkg.mjs my-deck.apkg --format json --map-intervals --out my-deck.ankiclone.json
node tools/convert_apkg.mjs my-deck.apkg --format tsv --front 0 --back 1
```

## Running Tests

```bash
node tests/test.mjs
```

## Hosting on GitHub Pages

All asset paths in `index.html`, `manifest.webmanifest`, and `sw.js` are relative (`./`), so the app works cleanly at `https://<user>.github.io/<repo>/` with no build step.
