# Agape Court Booker

This is a Playwright bot scaffold for Club Automation court booking, aimed at `https://agapetennis.clubautomation.com/`.

The live booking flow for this account is the classic reserve page at `https://agapetennis.clubautomation.com/event/reserve-court-new`, so the bot talks to that page directly and reuses the same AJAX form posts the site uses.

## What it does

- Logs in with either:
  - a saved Playwright session, or
  - `CLUB_USERNAME` / `CLUB_PASSWORD`
- Opens the classic court reservation flow
- Searches for your target date, club, and duration
- Picks the first matching start time from your preference list
- Opens the same confirmation preview popup as clicking the slot on the page
- Only submits the final booking if `DRY_RUN=false`

## Setup

1. Install dependencies:

```bash
npm install
npx playwright install chromium
```

2. Create your env file:

```bash
cp .env.example .env
```

3. Save a login session once if the club uses Cloudflare, MFA, or anything that makes scripted login flaky:

```bash
npm run save-session
```

The session is saved to `playwright/.auth/state.json` by default. The helper opens the real reserve page and waits until you are on member home or the reserve form before saving cookies.

## Usage

Run the safe preview flow first:

```bash
npm run book
```

With `DRY_RUN=true`, the script stops after it opens the slot preview. It does not submit the final confirmation.

If you later want a live booking run:

```bash
DRY_RUN=false npm run book
```

## Important env vars

- `BOOK_DEPARTMENT`: reservation type, for example `Pickleball`
- `BOOK_CLUB`: the `Where` field, for example `Fountain Valley Tennis & Pickleball Center`
- `BOOK_LOCATION`: optional service-location dropdown inside the selected club
- `BOOK_SURFACE_TYPE`: optional surface filter
- `BOOK_COURT`: optional specific court
- `BOOK_COURT_PRIORITY`: comma-separated preferred court order used when multiple matching slots exist
- `BOOK_DATE`: `YYYY-MM-DD` or `MM/DD/YYYY`; leave blank to derive from `BOOK_RELEASED_THROUGH_DATE + 1 day`
- `BOOK_RELEASED_THROUGH_DATE`: latest date already released by the club
- `BOOK_WAIT_FOR_RELEASE`: if `true`, the bot waits for the configured release clock before searching
- `BOOK_RELEASE_DATE`: date used with the release clock
- `BOOK_RELEASE_TIME`: release time, for example `21:00`
- `BOOK_RELEASE_TIMEZONE`: release timezone, for example `America/New_York`
- `BOOK_TIME`: preferred start time, for example `5:00 PM`
- `BOOK_FALLBACK_TIMES`: comma-separated alternates
- `BOOK_DURATION_MINUTES`: booking length, for example `120`

## Known limits

- If the club adds extra payment, waiver, or custom confirmation steps, the final live-confirm path may need another request branch.
- Club Automation clubs can customize labels and resource names, so optional filters like `BOOK_LOCATION`, `BOOK_SURFACE_TYPE`, and `BOOK_COURT` must match the exact text shown on Agape.
- The preview-only flow is the safest way to validate the slot selection before you let the script submit anything live.
