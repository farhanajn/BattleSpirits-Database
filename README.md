# BSDatabase

A mobile-first card database and deck builder for the **Battle Spirits** trading card game. It can be installed on a phone as a Progressive Web App (PWA).

## Features

### Card database
- Catalog of 15,639 card entries across 329 sets (12,871 entries are still marked as missing artwork)
- Filters for color, card type, format, cost, rarity, set, family, mechanic and card version
- Card pages with Japanese name, effects, format legality, copy limit and wiki link
- Related card suggestions based on families, keywords and color
- Save, copy or share a card as an image
- Featured cards on the catalog page

### Deck builder
- Multiple saved decks with format and restriction checks
- Cost and composition charts
- Import by pasting a list or uploading a file
- Export as JSON, CSV, text or PNG, or share a deck link

### Playtest simulator
- Test hands with Life, Trash, Reveal Top 3 or 5, and Undo
- Opening hand probability for each card

### Rules and rulings
- Turn sequence, deck construction and format reference
- Banlist and card rulings from the Battle Spirits Wiki

### Accounts and offline use
- Google sign-in to back up decks to the cloud
- Installable on Android and iOS, with offline support

### Admin tools
- Find and import new sets and cards from the wiki
- Back up, repair and roll back catalog data
- Check manually added artwork links

## Tech Stack

| Area | Tools |
| --- | --- |
| Frontend | React 19, TypeScript, Tailwind CSS 4, Vite |
| Charts and icons | D3, Recharts, Lucide |
| Backend | Node.js, Express |
| Auth and database | Firebase Authentication, Firestore |
| PWA | vite-plugin-pwa |

## Getting Started

You need Node.js 22.18 or newer.

```bash
git clone https://github.com/farhanajn/BattleSpirits-Database.git
cd BattleSpirits-Database
npm install
cp .env.example .env
npm run dev
```

Then open http://localhost:3000.

For production:

```bash
npm run build
NODE_ENV=production npm start
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Starts the development server |
| `npm run build` | Verifies the catalog and builds the app |
| `npm start` | Runs the server |
| `npm run lint` | Type-checks the code |
| `npm test` | Runs the main tests |
| `npm run test:historical` | Runs the historical import tests |
| `npm run download-data` | Exports wiki data to `public/cards.json` |
| `npm run clean` | Removes build output |

## Project Structure

```
server.ts         Express server and API routes
server/           Catalog, wiki, validation and security logic
src/components/   UI views and panels
src/utils/        Search, deck, sync and export logic
public/           Catalog data, icons and symbols
scripts/          Catalog build and export scripts
tests/            Automated tests
```

## Card Data

The app serves its catalog from `public/cards.json.gz`. The build checks the file's SHA-256 hash and its card and set counts, so update the expected values in `scripts/build-compressed-catalog.mjs` when you change the catalog.

`public/cards.json` is an older 2,353-card baseline. `npm run download-data` writes to that file, so it doesn't update the served catalog by itself.

## Configuration

All environment variables are described in `.env.example`.

To use your own Firebase project:
1. Replace `firebase-applet-config.json`.
2. Enable Google sign-in.
3. Change the admin account in `src/utils/adminAllowlist.ts` and `firestore.rules`.
4. Deploy `firestore.rules`.

Firestore catalog sync is frozen by default. To turn it on, set `VITE_FIRESTORE_CATALOG_SYNC_FREEZE` and `FIRESTORE_CATALOG_SYNC_FREEZE` to `false`.

## Automation

A GitHub Action checks manual artwork links daily at 00:00 WIB. It needs the repository variable `BSDATABASE_VALIDATION_URL` and the secret `VALIDATION_CRON_SECRET`.

## Disclaimer

This is an unofficial fan project and is not affiliated with Bandai. Battle Spirits names and artwork belong to their respective owners.
