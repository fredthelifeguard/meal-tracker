# Meal Tracker

A personal tracker for four things: **protein per meal** (goal 40 g at breakfast, lunch and supper),
**fiber per day** (goal 35 g), **calories per day** (goal 1,600) and **whole grains per day** (goal 2 servings).
Snacks are logged and count toward fiber, calories and whole grains, but not toward the meal targets.
All four goals can be changed in Settings.

It is built for one person on an iPhone: type what you ate, or tap a go-to or a recent food. The three meal
plates sit at the top with a whole-grain badge beside them, which lights up blue once the day's servings are
met. Fiber and calories are bars underneath. There are no streaks and no warnings: a missed target is just a
number, and going over one simply shows as full.

## How it is put together

| Piece | Where it runs | What it holds |
|---|---|---|
| The app (`index.html`, `app.js`, `nutrition.js`, `styles.css`) | GitHub Pages, as an installable web app | No data, no keys |
| Your data | On each device, synced to a `Meal Tracker` folder in your Google Drive | Everything you log, plus every food ever looked up |
| Lookup service (`worker/worker.js`) | A Cloudflare Worker | The Claude and USDA keys, as encrypted secrets |

When you type a food, the app sends **only that text** to the lookup service. The service:

1. asks Claude to split the text into foods and amounts ("two Jimmy Dean snack size sausage biscuits" becomes
   2 × one biscuit),
2. searches [Open Food Facts](https://world.openfoodfacts.org) for packaged products and
   [USDA FoodData Central](https://fdc.nal.usda.gov) for generic foods,
3. has Claude pick the matching record and the weight of one unit, and
4. falls back to a Claude estimate when neither database has the food. Those entries are tagged **estimate**.

Whole grains are the exception: neither database records them, so Claude always estimates the servings from
what the food is. One serving is 16 g of whole grain, about a slice of whole wheat bread or half a cup of
cooked oatmeal or brown rice. Foods that count show a **whole grain** tag in the log.

Every answer is saved with your data, so the same food is never looked up twice. Any number can be corrected
by hand; the correction is remembered for next time. Foods saved before whole grains were tracked get their
whole-grain number filled in quietly the next time the app opens.

## Run it on this PC

```
powershell -ExecutionPolicy Bypass -File tools\serve.ps1
```

Then open <http://localhost:8041/>. Drive sync only works from the published address, so locally the data
stays in that browser.

## Tests

The nutrition math lives in `nutrition.js` and is covered by `tests.js`. With the local server running, open
<http://localhost:8041/tests.html>. The page title and heading show the result ("All 39 tests passed").

## One-time setup

### 1. Lookup service (Cloudflare)

The Worker `meal-tracker-lookup` runs the code in `worker/worker.js`. To change it, open the Worker in the
Cloudflare dashboard, choose **Edit code**, paste the file and **Deploy**. The app keeps working against an
older copy of the Worker, but whole grains are only counted once the current one is deployed.

It needs three secrets under **Settings > Variables and Secrets** (type **Secret**):

| Name | Value |
|---|---|
| `ANTHROPIC_API_KEY` | Your Claude API key |
| `USDA_API_KEY` | Your free key from <https://fdc.nal.usda.gov/api-key-signup> |
| `APP_KEY` | A passphrase you make up. The app must send it with every lookup. |
| `GOOGLE_CLIENT_SECRET` | Optional. Keeps devices connected to Google Drive; see "Staying connected" below. |

Then open the app, go to **Settings > Food lookup**, enter the same passphrase and tap **Check connection**.
The passphrase syncs to your other devices through Google Drive.

The keys are never in this repository or in the browser. It is also worth setting a monthly spend limit on
the Claude key in the Anthropic Console.

If the Worker's address changes, update `lookupUrl` in `config.js`. If the app's address changes, update
`ALLOWED_ORIGINS` at the top of `worker/worker.js`.

### 2. Publish the app (GitHub Pages)

Push this folder to a GitHub repository, then under **Settings > Pages** choose "Deploy from a branch",
branch `main`, folder `/ (root)`. The app appears at `https://YOUR-USERNAME.github.io/meal-tracker/`.

### 3. Google Drive sync

The app reuses the Google OAuth client from the 40K inventory app (`googleClientId` in `config.js`). In
[Google Cloud Console](https://console.cloud.google.com/) under **Google Auth Platform > Clients**, open that
client and add this **Authorised redirect URI**:

```
https://YOUR-USERNAME.github.io/meal-tracker/
```

Then tap **Settings > Connect Drive** in the app, once on each device. Changes save on the device straight
away and reach Drive a few seconds later. If two devices change things, the newest edit to each entry wins.

#### Staying connected

On its own, a browser gets one hour of Google access at a time, and the app has to sign in again when it
runs out. Some browsers will not do that quietly, so the app shows "Reconnect Drive". To stay connected:

1. In Google Cloud Console under **Google Auth Platform > Clients**, open the client and add a **client
   secret**. Copy it.
2. Under **Google Auth Platform > Audience**, set the publishing status to **In production**. While it is
   "Testing", Google ends every lasting sign-in after 7 days.
3. In the Cloudflare Worker, add the secret `GOOGLE_CLIENT_SECRET` with that value and deploy the current
   `worker/worker.js`. `GOOGLE_CLIENT_ID` near the top of that file must match `googleClientId` in `config.js`.
4. On each device, open **Settings > Backup and sync** and tap **Stay connected** (or **Connect Drive**).
   Google asks once more, and after that the device stays connected until you tap **Disconnect** or remove
   the app's access in your Google account.

The lasting sign-in is kept on the device, sealed so that only the Worker can open it. The Worker stores
nothing; it opens the sealed copy only to ask Google for the next hour of access, which is limited to the
files this app created. If the client secret is ever replaced, each device connects once more.

### 4. Install on the iPhone

Open the published address in Safari, tap **Share > Add to Home Screen**, then open it from the icon.

## Using it

- **Log**: pick the meal (it guesses from the time of day), then type a food or tap a go-to or recent food.
- **Adjust**: tap anything in the log to change the portion (half, full, double), leave out or swap an
  ingredient for that day only, move it to another meal, or correct the numbers (protein, fiber, calories and
  whole-grain servings).
- **Go-tos**: build one on the Go-tos tab by adding ingredients with amounts, or tap **Save as go-to** next to
  any meal you have logged. Editing a go-to never changes what you already logged.
- **Also track**: water, meal times, portion notes, weight, medication dose day and side effects are off by
  default. Turn them on in Settings and they appear on a separate Health tab.
- **Water**: with water turned on, a tall water button stands to the right of the whole-grain badge on Today. Each tap adds 0.5 L and
  the button fills toward the day's goal (2.5 L, changeable in Settings). Undo appears for a few seconds after
  a tap; the Health tab has the larger step and a way to take water off.
- **Export**: Settings > Export for appointments gives a printable summary or CSV files for a date range.
  **Send to Claude** copies the same data as text, to paste into a Claude chat.

## Files

```
index.html, styles.css   the screens
app.js                   storage, lookups, Drive sync, and the interface
nutrition.js             the math: totals, goals, parsing, merge, export
tests.html, tests.js     tests for nutrition.js
config.js                lookup address and Google client ID (not secret)
sw.js, manifest.webmanifest, icon-*.png   install and offline support
worker/worker.js         the Cloudflare lookup service
tools/serve.ps1          local test server
```
