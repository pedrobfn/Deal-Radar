# Deal Radar

A static price tracker. GitHub Actions fetches prices, commits `data/history.json`, and publishes the site to GitHub Pages. Your API key never reaches the browser.

## Structure

```
.
├── index.html
├── styles.css
├── app.js
├── manifest.json
├── sw.js
├── watchlist.json
├── data/history.json          # sample prices until the first real run
├── scripts/fetch-prices.js
├── icons/
└── .github/workflows/update-prices.yml
```

## Setup

### 1. Bright Data
1. Sign up at https://brightdata.com (free tier: 5,000 credits a month, no card).
2. Go to **Web Access → Create an API → SERP API**, give it a name (this is the **zone name**) and create it. Do not choose "Fast SERP".
3. Copy an **API key** from your account settings.

### 2. GitHub repository
1. Create a **public** repository (needed for free Pages), for example `deal-radar`.
2. Upload these files to the `main` branch, keeping the folders. Git is the reliable way, because web upload can miss the hidden `.github` folder:
   ```bash
   cd deal-radar
   git init -b main
   git add .
   git commit -m "Initial app"
   git remote add origin https://github.com/YOUR-NAME/deal-radar.git
   git push -u origin main
   ```
3. **Settings → Pages → Build and deployment → Source: GitHub Actions.** (Not "Deploy from a branch".)
4. **Settings → Secrets and variables → Actions**
   - **Secrets** tab → New repository secret: `BRIGHT_DATA_API_KEY`
   - **Variables** tab → New repository variable: `BRIGHT_DATA_ZONE` = your zone name (defaults to `serp_api1`)

The first push may show a failed deploy if it ran before step 3. That is fine.

### 3. First run
1. **Actions → Update prices and deploy → Run workflow**, with **dry_run ticked**. Open the *Fetch prices* log: every listing shows `KEEP` or `skip` with a reason. A dry run uses credits too.
2. Adjust `watchlist.json` if good listings are skipped or wrong ones kept.
3. Run again with dry_run unticked. The sample history is discarded and real history starts.
4. Open `https://YOUR-NAME.github.io/deal-radar/`. On your phone: **Add to Home Screen** (Safari share menu) or **Install app** (Chrome menu).

**Expect no verdicts for the first week.** Badges need 7 earlier days of real data, and a true 30-day average needs 30.

## Adding products

Add an entry to `watchlist.json`:

| Field | Purpose |
|---|---|
| `id` | Unique and permanent; history is filed under it |
| `query` | What is searched |
| `model`, `gtin`, `upc` | Exact identifiers. Changing `model` resets that item's history |
| `match.models` | Model spellings; any one in the title is a match |
| `match.allOf` | Fallback: every group needs one of its words in the title |
| `match.noneOf` | Words that reject a listing (other sizes, accessories) |
| `minPrice`, `maxPrice` | Sanity limits against accessories and scams |

Please verify each model number against the box or the maker's site. `gtin`/`upc` are left blank for you to fill in. Google Shopping results do not include a GTIN field, so these only match when a seller puts the number in the title; model numbers and keywords do the real work.

## Stores

Edit `stores` in `watchlist.json`; set `"enabled": false` to drop one. Seller names must match exactly, so `Walmart - SomeSeller` is rejected.

## How the verdicts work

- **30-day average:** mean of the daily lowest credible price over the previous 30 days, not counting the latest day.
- **All-time low:** lowest price since *you* started tracking.
- **Crazy Discount:** at least 20% below the average and strictly cheaper than the next credible store.
- **True Low:** within 1% of the earlier low and at least 5% below average.
- **Good Drop:** at least 7% below average.
- **Inflated / Fake Sale:** advertised as on sale but less than 3% below average.
- **Deal score:** 3 points per percent below average, plus 10 for a record low, plus up to 10 for beating the next store (0–100).

Thresholds are in `RULES` at the top of `app.js`.

## Quota

8 products × 2 runs × 31 days ≈ 500 requests a month, plus retries and dry runs. At most `maxRequestsPerRun` (40) are sent per run. The 5,000 credits are shared with other Bright Data products on your account. If you add funds, usage beyond the free credits is billed.

## Limits worth knowing

- Google Shopping does not show every store for every product, so "beats the next store" means the next one *seen that day*.
- A marketplace seller shown only as "Walmart" or "Amazon" cannot be detected.
- When a listing has no direct retailer link, the button searches that store for the model number.
- Member pricing (Costco, Target Circle), coupons, tax and shipping are not modelled.
- GitHub can delay scheduled runs, and may disable schedules in public repositories after 60 days without activity.

## Changing the app

Bump `VERSION` in `sw.js` whenever you edit a shell file, or installed copies keep the old one.

To preview locally: `python3 -m http.server 8000`, then open `http://localhost:8000`.
