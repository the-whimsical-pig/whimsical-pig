# The Whimsical Pig — site rebuild

Rebuild of https://www.thewhimsicalpig.com. Plain HTML/CSS/JS, no build step:
open `index.html` in a browser to preview.

## Hosting (Cloudflare, free)

The site runs on the shop's Cloudflare account, as the Worker `whimsical-pig`
(https://whimsical-pig.whimsicalpig.workers.dev until the domain is connected).
Every push to `main` deploys automatically (settings in `wrangler.jsonc`), as long as the
Worker is connected to this repo in Cloudflare (Worker → Settings → Build, branch `main`,
deploy command `npx wrangler deploy`). The `name` in `wrangler.jsonc` must match the
Worker's name exactly, or the deploy won't update it. Cloudflare's drag-and-drop uploader
can't take this repo as-is because of the shop back end; use the Git connection instead.

## Pages

| File | What it is |
| --- | --- |
| `index.html` | Home: the full logo with the flying pig, featured banners, specialties, a peek at our work, and how ordering works |
| `work.html` | **Our Work**: the full gallery with Military / Framing / Apparel / Awards & Gifts filters |
| `visit.html` | **Visit**: address, hours, phone, email, map, and ways to reach us from out of town |
| `shop.html` | Online shop: items from Square with options, prices and stock left, sort and "Shop by event" filters, a cart, and card payment right on the page |
| `sign.html` | Printable partner sign with a QR code (opened from the admin page) |
| `vendor/qrcode.js` | QR code maker for the sign (MIT license, by Kazuhiko Arase) |
| `admin.html` | **Shop admin** at `/admin`: order requests, online orders, adding and editing shop items, stock counts and a setup check |
| `src/worker.js` | The shop's back end (runs on Cloudflare): item list, checkout, Square payment notices, admin |
| `order.html` | **Start an Order**: a step-by-step form with example pieces, questions per order type, and photo uploads |
| `story.html` | **Our Story**: the shop's story with the pig painting. Written from known facts only — add your own history (who started it, how, and why a pig) |
| `help.html` | **Help & FAQ**: common questions, what to have ready for each order type, how to mail items in, and caring for a framed piece |
| `site.css`, `site.js` | Shared look, header, footer and product list for every page |
| `settings.js` | **Edit this** for review and gift card links and the FAQ answers (banners are easier from `/admin` → Banners) |
| `shop-items.js` | Backup item list, shown only until Square is connected |
| `order-config.js` | **Edit this** to change order types, examples and questions, and where orders are sent |

## Shop-wide settings (`settings.js`)

| Setting | What it does |
| --- | --- |
| `announcement` | A notice bar at the top of every page, e.g. holiday order deadlines or closures |
| `reviewsUrl` | "Leave us a review" in the footer. It's `/review`, which forwards to Google's review box (`REVIEW_URL` in `wrangler.jsonc`). Print a counter sign from `/admin` → Setup → **Print Review Sign** |
| `giftCardUrl` | Adds a Gift Cards panel to the Shop |
| `faq` | The questions and answers on the Help page |
| `localPhotos` | File names of extra photos you've added to `images/` for cards that still use the current website's pictures |

**Please read through the FAQ answers.** They're written to be safe and general
(no promised turnaround times or deposit amounts). Once the shop decides on a
deposit policy or typical turnaround, put it in those answers so customers see it
before ordering.

## The shop and its admin page

**Square is the one place for shop items, prices, photos and stock.** Anything in
the Square category **Website** shows in the online shop. In-store and online sales
come out of the same stock count, and Square adds sales tax at checkout.

**How it works**

- **Shop page:** lists everything in Square's Website category, with options like
  sizes, price and how many are left. Customers can sort, filter by event or partner,
  add items to a cart, choose pick up or shipping, and pay by card right on the page.
  A size and a phone number are required before checkout.
- While a customer is paying, their items are held for 30 minutes so two people
  can't buy the last one.
- When Square reports a payment, it shows in the admin page under **Online Orders**.

**The admin page** (`/admin`, password protected) has these tabs:

| Tab | What it's for |
| --- | --- |
| Order Backup | A backup copy of every Start an Order request, with photos (orders are worked in shopVOX). Search, see whether each one reached shopVOX ("In shopVOX ✓"), resend one that didn't, email or call, delete. |
| Shop Orders | Paid orders from the website shop: items, pick up or ship address, buyer email. Mark them ready and picked up / shipped, and add notes like tracking numbers. |
| Shop Items | Every item in Square. **+ Add Item** (name, event or partner, sizes, price, a higher 2XL-and-up price, tax, photo). Edit name, description, event and price; turn "On the website" on or off; click the picture box to add or change a photo; count stock with + and −. Everything is saved in Square, so the register matches. |
| Banners | Notices on the website: a thin **top bar** or a big **feature banner** with a photo and a button. Pick the pages, the colors, and start/stop dates (a holiday deadline banner turns itself off after the date). Ready-made starters for holiday deadlines, closures and events. Ready-made holiday banners (closed for New Year's, Memorial Day, July 4, Labor Day, Thanksgiving, Christmas; Valentine's, Mother's/Father's Day, graduation, Military Appreciation Month, Veterans Day, Christmas order-by) come with the next dates filled in. **Holiday logos** (bottom of the tab): holiday versions of the big logo, header logo and flying pig, Off / On now / on between two dates every year. Use PNGs with see-through backgrounds. **Reviews on the home page**: paste reviews from Google with the reviewer's name; the home page shows up to 6 (hidden when there are none). |
| Site Photos | Every photo on the site, grouped by where it shows: Our Work (add, caption, replace, remove, move a photo to another group, rename a group), each page (home slideshow, Our Story, Visit…), and the Start an Order cards (replace or add a photo). **Use the original** undoes a change. |
| Facebook Posts | Makes a picture for a Facebook post (square, tall, wide, Story, page cover or event cover) with the logo, your words and any site photo or one from your device, plus a ready-to-paste caption. Pick a starting point, edit, **Download Picture**, **Copy Caption**, post. Nothing is saved; it all happens in the browser (`social.js`). |
| Setup | A checklist of what's connected, with anything missing in red. **Test shopVOX** checks the shopVOX connection. Also **Website visits** (page views, top pages, where visitors came from, orders started and sent; counted by the site itself, no cookies), **Delete Test Orders** (from Order Backup and their shopVOX leads) and **Download a Backup** (all orders and settings as one file, without photos). |

**More on the shop tools**

- **Low stock:** items at 2 or fewer (change with the `LOW_STOCK` variable) show in red on Shop Items, with a dot on the tab.
- **Telling customers (shop orders):** when a shop order is set to *ready* (pickup) or *picked up / shipped* (shipping), a message pops up already written. Edit it, then **Open in My Email** (your own email app, with it filled in) or **Text Them** (opens Messages on a phone). The card then shows "Told: Ready for pickup · text · Nov 5".
- **Pre-orders:** tick *Pre-order* on an item to sell it before it's made (event shirts). Stock doesn't limit it, customers see "Pre-order · Ready by …", and it stops on the last day you set. **Online Orders** shows a running "Pre-orders to make" count by size.
- **Partner pages:** Shop Items → **Partner Pages** lists a link for each event or partner, like `/shop.html?c=lewis-county-ren-faire`, which opens the shop on just their merch with an "Official merch" header. **QR Sign** opens a printable sign for their table.

**Adding things to the online shop**

Easiest: `/admin` → **Shop Items** → **+ Add Item**. Or in Square itself:

1. In Square: **Items → Categories → Create category** named **Website** (once).
2. Create or open an item, add its photo, price and options (sizes, colors…), and
   add it to the **Website** category. Turn on **stock tracking** if you want the shop
   to show how many are left and stop selling at zero.
3. It appears on the website within a minute.

**One-time setup**

Already in the code (`wrangler.jsonc` → `vars`): the Square location ID
(`6875TE29BSGD6`, Downtown Watertown Location) and $5 shipping (`SHIPPING_FEE`).

1. **Square app.** At https://developer.squareup.com, sign in with the shop's Square account
   and create an app (any name, e.g. "Whimsical Pig website"). Switch to **Production** and copy:
   - the **Application ID** (starts with `sq0idp-`, not secret): put it in `wrangler.jsonc` as
     `SQUARE_APPLICATION_ID`, or send it to whoever maintains the site.
   - the **Access token** (secret): add it in Cloudflare as a **Secret** named `SQUARE_ACCESS_TOKEN`
     (*Workers & Pages → whimsical-pig → Settings → Variables and Secrets → Add*).
2. **Admin password.** Same place: Secret `ADMIN_PASSWORD`. Then open `/admin` and log in.
3. **Check it.** `/admin` → **Setup**: everything should be green. Then buy one item yourself.

With the Application ID set, customers pay by card **right on the shop page** (Square's secure
card box; card numbers go straight to Square, never to this site). Payments are recorded the
moment they go through, so no webhook is needed. Without it, Buy sends customers
to Square's own checkout page instead, which needs a webhook (`payment.updated`, URL
`/api/square-webhook`, signature key as Secret `SQUARE_WEBHOOK_SIGNATURE_KEY`) to record payments.

Optional: `SQUARE_SHOP_CATEGORY` to use a category name other than "Website".

**shopVOX (one place to track custom orders)**

Every "Start an Order" request is copied into shopVOX as a **Sales Lead**: customer, phone,
email, needed-by date, every answer, and links to their photos. The admin page shows
"In shopVOX ✓" on each one, or a **Send to shopVOX** button if it didn't go through.

1. In shopVOX: your name (top right) → **My Profile → API Access → Show**.
   Use **Regenerate** if the token was ever shared anywhere.
2. In Cloudflare (*Workers & Pages → whimsical-pig → Settings → Variables and Secrets*), add:
   - `SHOPVOX_ACCOUNT_ID` (the Account ID)
   - `SHOPVOX_API_TOKEN` as a **Secret** (the API Token)
   - `SHOPVOX_PIPELINE` and `SHOPVOX_STAGE` are already set in `wrangler.jsonc`
     ("Sales Pipeline", starting in "Assigned"). Change them there if the pipeline is renamed.
   - `SHOPVOX_SALES_REP` ("Katarina Carman", in `wrangler.jsonc`) is the sales rep every website lead
     is assigned to. It must match her name in shopVOX exactly. The lead's expected close date
     is the customer's "needed by" date, and the first photo goes into the lead's Assets.
   - Military orders: the soldier picks their unit from suggestions (`units.js`, built from the
     shopVOX customer list). When it matches a shopVOX customer, the lead goes on that unit's
     record; a new unit comes in as a new customer under the unit's name.
   - Lead sources name the order type ("Website – Military Framing"), falling back to "Website".
   - So Katarina hears about each new website order: shopVOX **Settings → Notifications →
     Sales Leads → Created → Sales Rep**.
3. `/admin` → **Setup → Test shopVOX**.

To see customer emails on each order, connect the shop's inbox inside shopVOX (its email
integration links emails to quotes and orders), and send order updates from shopVOX.


Until Square is connected, the shop shows the items in `shop-items.js` with "Call to Order" buttons
(or a payment link pasted into `buyUrl`).

## Setting up "Start an Order"

Every order is saved on the admin page (**Order Backup**, with photos) and sent to
**shopVOX as a Sales Lead** with the photo links (see "shopVOX" above).

Customers pick what they want, choose a starting example, answer that order type's
questions, add photos and contact info, review, and send. You get one tidy message
with everything, plus an order reference like `WP-261015-K3QZ`.

**Where orders go:**

- **Admin page (always, on the live site):** every order is saved with its photos and
  shows up at `/admin` → **Order Backup**, and goes to shopVOX as a Sales Lead. Customer uploads open only for someone logged in, or through
  the private links in the shopVOX lead.
- **shopVOX:** each order becomes a Sales Lead there (once connected), with links to the photos.
- **Email copy (optional):** create a free form at https://formspree.io and paste its URL as
  `endpoint` in `order-config.js` to also get each order by email.
- **Fallback:** if the site can't save (for example a copy opened from a zip), the customer's
  email app opens with everything filled in.

The order types and questions follow the shop's own checklists (embroidery and military
framing) and the past year of orders: military plaques and framing were most common, then
embroidery and apparel, then plaques and engraving. Every order also asks when it's needed
in hand and whether it will be picked up or shipped (with the address if shipped).

**Made to prevent mistakes:** answers (and photos) survive a refresh, each order is only
saved once even if sent twice, phone/email/date/ZIP are checked, sizes are a grid, the rank
is picked from a list, and the review step has a "Check the spelling" box for everything
we engrave. Customers short on time can use **"Leave your number and we'll call you"** on
the first step; that comes in as a "Call-back request" lead in shopVOX.

**Changing questions:** each order type in `order-config.js` has a `questions` list.
Question types are `text`, `textarea`, `number`, `date`, `select`, `radio` (pick one)
and `checks` (pick several). Add `required: true` to make one mandatory.
The questions and options there are a sensible starting point; adjust them to
how the shop actually works (for example, your real background and frame choices).

**Example photos:** each order type and example can name a photo from
`images/work/` with `photo: "<name>"` (the file name without `-sm.webp`). Examples
without a photo show a plain card.

## Photos of our work

All shop photos live in `images/work/`. Each one has three files: a full size
`<name>.webp` (shown in the pop-up viewer), and two small copies, `<name>-sm.webp`
(640px) and `<name>-xs.webp` (480px). The browser picks whichever small copy suits
the screen. The list of photos, their groups and captions is `WORK` at the top of
`site.js`. The groups become the filter buttons on the Our Work page.

To add a photo: save all three sizes in `images/work/` (about 1400px, 640px and
480px on the long side, WebP), then add a line to `WORK` with the file name, group and caption. The home
page slideshow, specialties and preview pick their photos by name in
`index.html`; Our Story and Visit pick shop photos the same way.

Pig cursors: `images/cursor-hoof.png` (a hoof print for the normal pointer) and `images/cursor-tail.png` (a curly tail over links and buttons), with `@2x` versions for sharp screens.

Brand images: `images/logo-full.webp` (full logo with the name, used on the home page),
`images/flying-pig.webp` (the flying pig mascot), `images/logo-mark.webp` (header/footer logo), `images/favicon.png`, and `images/painting.webp` (the pig
painting on Our Story). White backgrounds were made transparent.

`images/logo-original.png` is the original logo file. `images/logo.png` is the same
logo with the black background around it made transparent; the site uses that one.

## Speed

- Fonts are hosted in `fonts/` (no trip to Google), and the two main ones are preloaded.
- `_headers` tells browsers to keep photos for a week and fonts for a year. Pages, CSS
  and JS are checked on every visit, so changes show up right away.
- Photos below the first screen load only when scrolled to, and the home slideshow
  loads each photo just before it's shown.

## Downloading the current site into `original/`

Pick one option:

**Option 1: wget (Mac/Linux, or Windows via WSL)**

```sh
cd original
wget --mirror --convert-links --adjust-extension --page-requisites --no-parent \
     -e robots=off https://www.thewhimsicalpig.com/
```

**Option 2: HTTrack (Windows/Mac app)**

Install HTTrack from https://www.httrack.com, start a new project, enter
`https://www.thewhimsicalpig.com/`, and choose the `original` folder as the save location.

**Option 3: from the browser, one page at a time**

Open each page, press Ctrl+S (Cmd+S on Mac), and choose "Webpage, Complete".
Save the files into `original/`.


### Website orders in shopVOX

Each website order becomes a shopVOX **sales lead** with every answer, the customer's details and **every photo and PDF** under Assets (sent together as `asset[]`, the way the shop's shopVOX keeps them all). The lead's details start with a link to **one page with all the customer's photos and answers**, which has a **Download all photos** button (one .zip). Quotes and sales orders are made in shopVOX as usual; photos added to a quote carry over to its sales order. (Making sales orders from the website was tried and removed: shopVOX's API on this account can't attach photos to a sales order or pick the real product for a line item.)


## Pages for search and for soldiers

- `fort-drum.html`, `guidons.html`, `snowshoes.html`, `plaques.html`: service pages (linked from the home page's specialties and the footer, listed in the sitemap). Shared styles are the `.svc` rules at the end of `site.css`.
- `_redirects`: the old website's page addresses (location.html, regulation-guidons.html, 10th-mountain-snowshoes.html…) send visitors to the matching new page, so Google results and old links keep working once thewhimsicalpig.com points here.

## Preview site (test changes before they go live)

A second copy of the site, **whimsical-pig-preview**, built from the `claude/kind-turing-6oczei` branch. It has its own empty database and no Square or shopVOX keys, so test orders never reach customers, Square or shopVOX. Every page shows a yellow "Preview site" strip, and Google is told not to list it.

**One-time setup (Cloudflare dashboard, the shop's account):**
1. Workers & Pages → Create → Import a repository → `the-whimsical-pig/whimsical-pig`.
2. Project name: `whimsical-pig-preview`. Under build settings set **Deploy command** to `npx wrangler deploy --env preview`, and the **production branch** to `claude/kind-turing-6oczei`.
3. After the first deploy: the new Worker → Settings → Variables and Secrets → add the secret `ADMIN_PASSWORD` (can be different from the live one).
4. The preview lives at https://whimsical-pig-preview.jeepboy9478.workers.dev (set up on the developer's Cloudflare account, separate from the live site).

**How changes flow:** new work is pushed to `claude/kind-turing-6oczei` first → it appears on the preview site → once it looks right, it's merged into `main` → the live site updates.

### Versions tab (preview site only)
On the preview site's admin page, **Versions** shows what's waiting to go live, with **Go Live**, and lets you put the live site or the preview **back to an earlier version** (this adds a new version that matches the old one, so it can be undone the same way). It only changes the website's code, never orders, banners, photos or other saved things. **Reset Preview Data** empties the preview's own test data.

One-time setup: a GitHub fine-grained token for `the-whimsical-pig/whimsical-pig` with **Contents: Read and write**, saved as the secret `GITHUB_TOKEN` on the preview Worker (the tab walks you through it).

## Shadow Box & Frame Planner (`planner.html`, `planner.js`, `planner-defaults.js`)
Six short steps: **Start** (shadow box or flat frame, then one of the shop's starter ideas or from scratch), **Size & colors** (any listed size or a custom one typed in, background/backing, frame, and for frames a mat), **Your items**, **The plate**, **Arrange**, **Send it**. "Not sure? Skip ahead" on every step jumps to the end, where customers can just write what they have in mind. The page says plainly it's only for planning and the shop frames almost anything, in any size.

The look follows the shop's own work: mahogany frames on black, an optional bordered window around each piece (white, gold, silver, red, black — the shop can add colors) and thin lines joining the pieces. With no photos and a few small pieces, they sit on each side of the plate, the way the shop lays out guidon boxes. Starter ideas include Guidon with rank & plate, Flag, ribbons & coins, Company guidons, Guidon & coin collection, Unit colors & plate, Uniform jacket and the 10th Mountain snowshoe.

**Layouts** (Arrange step, or set per starter idea in admin): *Neat rows*, *Around the center* (the biggest piece in the middle with the rest down its sides, like a unit print or colors with guidons around it) and *Collection grid* (like pieces in even rows, for coins and crests). Dragging snaps into line with the middle of the box and other pieces (pink guides); **Center It** and the arrow keys (Shift for 1 inch) fine-tune the picked piece. **Share This Plan** packs the plan (not customer photos) into a link that opens it on any device.

Items are plain, common-size blanks, each with sizes to pick from; customers can type any other size, and **Something else** adds anything with its own name, shape and size. In frame mode only items marked "fits a flat frame" are offered. Everything is drawn at its real size and keeps a set distance from the edge (0.75 in to start). The planner lays everything out (neat rows, or packed tighter when full) and offers a bigger size when things don't fit. Dragging only works on the Arrange step, so phones can scroll normally; on phones the picture stays at the top while choices scroll below.

**Admin → Shadow Box Planner** controls all of it (saved with the site settings as `planner`, sent in `/api/site`):
- **Items**: add, rename, remove or reorder; group, plain shape, color, "fits a flat frame", sizes; a picture or PDF (first page) of the real thing.
- **Starter Ideas**: ready-made plans (type, size, items and their sizes, plate and wording).
- **Sizes, Colors & Mats**: box sizes, space around the edge, backgrounds, frames, mats and mat borders.
- **Plates & Wording**: plate colors and widths, and suggested plate wording (Retirement, PCS…).

`planner-defaults.js` holds the starting lists, used until the shop saves its own. PDFs are read in the browser with PDF.js (`vendor/pdfjs/`, Apache-2.0), loaded only when a PDF is picked.

The plan stays in the customer's browser. **Use This Plan in My Order** opens Start an Order (Military Framing → Shadow Box, or Framed Guidon or Flag for a frame) with the plan's picture added to their photos, the matching items ticked, and a "Shadow box plan" line (type, size, colors, mat, every item and size, the plate wording and their notes).

## Order Board (orders.thewhimsicalpig.com)

**shopVOX work inside the app** (all in `svRoute()` in the Worker; needs a shopVOX API token with write access):
- **New Order** can make the sales order in shopVOX too, with its items and prices (shopVOX only takes items when an order is made; changing items later is done in shopVOX). The customer box looks up shopVOX customers (kept a day per search).
- **Open an order** to see everything shopVOX has for it: dates, PO, contact, sales rep, terms, addresses, tags, items with descriptions and custom fields, charges, tax, total, payments, linked quotes and invoices, jobs (stage, step, details, current proof), notes and files. Add a note, upload a file or a proof, change the due date or title, or press **Make Invoice**. Opening an order asks shopVOX 4 times; the result is kept 10 minutes (Refresh asks again).
- **No quotes**: the shop makes sales orders. Columns are New → Proof Sent → Approved → Making It → Ready for Pickup.
- **Orders from shopVOX start "not sorted"** (`board_jobs.sorted = 0`): shopVOX doesn't keep proof status (its job steps are rarely moved and proofs are sent outside it), so Today lists them under "Where are these?" and they make no to-dos until someone answers or changes the order. Each has a suggestion worked out from what shopVOX does know (`suggest()` in `board.html`): In process → Making it; paid in full and due over a week ago → Picked up; on Hold → Proof sent (waiting on the customer); paid → Making it; due over 3 weeks ago and unpaid → Ready for pickup (the shop's terms are "upon pickup"); past due → Proof sent; otherwise Needs a proof. **Use all suggestions** sorts every one at once. Nothing is changed in shopVOX.
- **New Sales Order** is at the top of the menu (the pink + in the bottom bar on phones). Typing the customer lists matching shopVOX customers to tap; quick buttons set the due date 1–4 weeks out. After it's made, the new order opens.
- **Products like shopVOX**: shopVOX's API can't list products or run its price calculator, so the app learns the products from sales orders (`svLearn()`, kv `sv_products`: product name, type, sale type, unit, last price, custom fields with the dropdown choices seen). Every order opened in the app teaches it; Settings & Help → **Learn products from shopVOX** reads the last 300 (20 per step). In a new sales order, picking a product fills its last price and shows its fields; the line goes to shopVOX with `product_name`, `product_type`, `sale_type`, `uom` and `custom_fields`. Products from the price lists (below) are offered too, with their list price.
- **Figure price (shopVOX's calculator in the app)**: `svLearn()` also keeps each product's recipe from its orders (`lineItemPricing`: the sizes and options it asks for, and its parts with formula, price, sheet size, waste setting, other/setup charges, option filter like `Rush`), and every material seen on an order with its price (kv `sv_materials`). Settings & Help → **Load price lists (CSV)** takes shopVOX's Materials, Products and Modifiers exports and keeps them in D1 (kv `pb:meta`, `pb:0…`; materials add to what was loaded before, since shopVOX exports at most 5,000 rows at a time). In a new sales order, **Figure price** adds it up the way shopVOX does (`figure()` in board.html): Area parts by the square inch (whole sheets when the material counts waste), Perimeter parts by the foot (2 × (W + H) / 12), Unit parts by the piece, other charges added, option parts only when ticked, and "PBase" parts (Rush +25%) as a percent of the parts marked "include in base price". A Basic product (a package) keeps its set price plus any ticked extras. Today's prices come from the price lists, else from the last order that used the part. The panel is laid out like shopVOX's line item: Modifiers (sizes, Rush, Sew-Down, Shadowbox), Dropdown Menus (framing always gets Mat 1–4 (Enter Below), Foamcore, Glass, Moulding, Stretcher Bars), the other parts in the price, then Custom Fields. The price, the description ("Width: …", "Mat 1: …", "Moulding: …") and the Mat 1–4 fields are filled in. shopVOX's API only takes name, quantity, price, description, product and custom fields for a new line, so the Modifiers and Dropdown Menus have to be set again in shopVOX if its own parts breakdown is wanted. Settings also takes the **pricing templates** text file pulled from shopVOX (every framing product's modifiers with their starting values, fixed parts, labor rates, and each dropdown with its allowed choices; `parseTemplates()`), kept with the price lists as `templates`; a product with a template uses it (packages start at their Min unit price). A test (Dec 2026, SO 24811) showed shopVOX's API drops the sizes and dropdown picks (and, with `product_id`, the product name and custom fields too), so the app no longer sends them (`send_pricing` is always false; `svPricingTry`/`svPricingCheck` are kept for reference).

- **New sales order, screen by screen**: Customer → What → Details → Items & price → Date & files → Review. Every step can be opened from the bar at the top at any time. "What" and "Details" use the website's own order types and questions (`order-config.js`, loaded by the board), so changing that file changes both. The answers become the order's title (until someone types one) and its shopVOX description; "Items & price" offers the shopVOX products that fit what was picked (an answer like "Medium" puts the Medium product first, then the most used). Files picked go into the order's Assets once it's made. Customer contacts can be added from the Customer step (`POST /api/orders/sv/customers/{id}/contacts`). Lists of products and materials put the most used first (shopVOX order counts, the board's own orders and what's picked on this device). Checked against SO 22012 ($366.51) and SO 24660 ($273.33 before the price was changed by hand).
- **Suppliers** (Settings & Help; kv `suppliers`, starting with International Moulding, Decor Moulding, Omega Moulding, SanMar, Marco Awards Group, SM Cristall, Stahls): website, a search address (search their site for TEST and paste the address), phone, account #, notes and "things we buy here" words. Each material has a supplier; the one used last time for the same material is picked by itself (kv `supplier_memory`), else by the words. The Shopping List is one box per supplier with **Open site**, **Search** per material, **Copy list** and **All ordered**. None of these sites has an ordering API for a shop this size, so ordering itself is still done on their sites.
- **Orders filters**: All open, Past due, Due in 7 days, Owes money, On hold (shopVOX's Hold), Not sorted yet. On phones the board shows one column at a time with a tab for each.
- **Phones**: a bottom bar (Today, Orders, +, Shopping, More), the full menu opens as a sheet from More, and an order fills the screen with its main button always in reach.
- **Opens fast**: the last board is kept on the device (`localStorage` `wp-board`, removed at log out) and shown at once, then the fresh one replaces it a moment later.
- **Website orders** show on Today with what they sent and a link to every answer and photo. The app suggests open orders with the same email, phone, name, last name or unit (shopVOX's contact name is kept in `board_jobs.contact` for this). **Add to** puts it in that order's notes, and for a shopVOX order adds the same note and the photos there (`/api/orders/web/:id/link`). **Make Sales Order** makes the SO in shopVOX with everything they sent in its description and the photos as its files. **Not an order** hides it (`requests.job_id = -1`). Website orders still go to shopVOX as sales leads until the owner turns that off in Settings & Help (kv `web_leads`).
- Text shopVOX keeps as web page code (`<p><strong>…`) is shown as plain words (`svPlain()`).
- **Invoices** lists the newest 50 invoices with what's still owed and when each was last emailed. shopVOX's API can't email invoices or send proofs to customers, so that's done in shopVOX.

**Views and reminders.** Orders can be seen as a Board, a Calendar (due dates plus when each step should happen) or a sortable List. Today shows the to-do list and everything due in the next 2 weeks. The to-do list also reminds to call when an order is ready (with what they still owe), to call again if it isn't picked up, and any **Remind me** date set on an order.

**Keeping shopVOX up to date with few calls (no webhooks needed).** Screens read the website's own copy (D1), never shopVOX. While the app is on screen anywhere, it asks the Worker to check shopVOX about every 2 minutes; the Worker checks at most once every 110 seconds however many people have it open, and not at all when nobody does (the 30-minute weekday cron only runs if the app was used in the last 45 minutes). A check reads sales orders dated in the last 60 days, 200 per call (usually 1 call); once an hour it reads the last year instead, to catch changes to older open orders. Each order's "last changed" time (`sv_updated`) is compared, and only orders that changed have their saved details cleared, so opening an order (4 calls) is free until it changes (kept up to 4 hours). An order open on screen refreshes itself when it changes. Roughly 300 calls per 9-hour day of use, about 6,000 a month if the app is open all day every weekday. Webhooks (`/api/shopvox-webhook`, Secret `SHOPVOX_WEBHOOK_KEY`) are supported if the shop ever adds them, but aren't needed.

**Access levels.** Each person is an Owner, Manager, Staff or Production (`users.role`), and an owner can turn single switches on or off for one person on the Team page (`users.perms`). Switches: see prices and money, make invoices, add and change orders, work in shopVOX, read and answer email, change reminder days. Everyone can see the board, move orders along, tick off to-dos and set reminders. Only owners manage the team and connect email. The Worker enforces all of it (`permsOf()` / `can()`): people without money get orders with the prices taken out, people without "add and change orders" can only change an order's steps, materials and reminders.

**Email (the shop's Outlook).** Each order shows every email to or from that customer's address (taken from shopVOX's contact, or typed in), and they can be read and answered there; attachments can be downloaded or saved straight into the shopVOX order's files. The **Email** page shows the newest inbox emails with the order each belongs to, and an unknown sender can be added to an order in one step. New emails from customers on an order show on Today. Emails are read as plain text, so nothing in them can run. Email costs no shopVOX calls. Setup, once:
0. You need a Microsoft *directory* (tenant) to register an app. A personal account (outlook.com, hotmail.com, live.com; Microsoft 365 Family is still personal) doesn't have one, and signing in with it gives "Selected user account does not exist in tenant 'Microsoft Services'". Fix: finish the free sign-up at https://signup.azure.com with that account first (in a private window; pick "personal"; it asks for a card to verify you, but app registrations are free). That creates a directory you can use. When registering, pick "Any Entra ID tenant + Personal Microsoft accounts".
1. Sign in at https://entra.microsoft.com with that account → **App registrations** → **New registration**. Name: "Whimsical Pig Orders". Supported accounts: **Accounts in any organizational directory and personal Microsoft accounts**. Redirect URI (Web): `https://orders.thewhimsicalpig.com/api/orders/mail/callback`. Add more redirect URIs for every address the app is used from, e.g. `https://thewhimsicalpig.com/api/orders/mail/callback` and the preview's `https://whimsical-pig-preview.jeepboy9478.workers.dev/api/orders/mail/callback`.
2. Copy the **Application (client) ID** into Cloudflare as the variable `MS_CLIENT_ID`. Under **Certificates & secrets** make a **New client secret** and add its *Value* as the Secret `MS_CLIENT_SECRET` (it expires; renew it before then).
3. Under **API permissions** add Microsoft Graph delegated permissions `Mail.ReadWrite`, `Mail.Send`, `User.Read`, `offline_access`.
4. In the app, an owner goes to Settings & Help → Email → **Connect Outlook** and signs in to WhimsicalPig@hotmail.com.

**Accounts.** Everyone logs in with their own email and password (table `users`; passwords are PBKDF2-hashed; sessions in `user_sessions`, cookie `wp_orders`, 30 days). The first time the app is opened it asks to make the first account, which becomes an owner; to prove it's the shop, that form asks for the website's Shop Admin password (`ADMIN_PASSWORD`), only that once. Owners see a **Team** page to add people, make them owner or staff, set a new password, or turn an account off. Staff can use the board but can't change Reminder days or the team. Every change to an order is saved with who made it (`board_activity`) and shown at the bottom of the order. **Light / Dark / Auto** is at the bottom of the menu (and on My Account on phones), saved per device.
One screen for every job the shop is working on, for the whole team. It's its own app at its own address, not part of Shop Admin: on **orders.thewhimsicalpig.com** the board is the home page and the website's pages aren't shown (any other page there goes back to the board). It uses the same password and database as the website, so website "Start an Order" requests can be added to it. On the website's own address it's only at `/board`, linked from nowhere (that's how to try it on the preview site).

**Connecting the address (once, in the shop's Cloudflare account):** Workers & Pages → `whimsical-pig` → Settings → Domains & Routes → Add → Custom domain → `orders.thewhimsicalpig.com`. Cloudflare makes the DNS record itself (thewhimsicalpig.com has to be on Cloudflare). To use a different address, add it the same way and set the variable `ORDERS_HOST` to it; without `ORDERS_HOST`, any address starting with `orders.` shows the board.

- **To do today** lists what needs doing now, worked out from each order's due date: send a proof, order a material, send a job out for engraving, chase engraving that isn't back, finish the order. Each line has a button that does it (Proof Sent, Ordered, Sent Out, It's Back, Ready for Pickup).
- **Board**: columns New → Proof Sent → Approved → Making It → Ready for Pickup. Tap an order to change anything; changes save by themselves. **Picked Up** takes it off the board (kept for 14 days, and always in the backup).
- **Shopping List**: every material still to order across all orders, with its order-by date, and what's on the way.
- Website "Start an Order" requests from the last 60 days show at the top until they're added to the board.
- How far ahead each step happens is set at the top of the script in `board.html` (`LEAD`, in work days): proof 5, materials 7, engraving out 7, engraving back 2, finished 1 day before it's due.
- **Next** under each order moves it one column on; **Picked Up** takes it off the board.
- **Settings & Help**: how the board works, in plain words, and the reminder days (how many work days before the due date each step should be done). Saved on the website (`kv` key `board_settings`), starting at proof 5, materials 7, engraving out 7, engraving back 2, finished 1.
- **shopVOX sales orders come in by themselves** (needs shopVOX's Advanced API add-on, and the same `SHOPVOX_ACCOUNT_ID` / `SHOPVOX_API_TOKEN` as the website). To keep calls low it doesn't check all day: opening the board checks (unless someone did in the last 2 minutes), and the Worker checks every 30 minutes on weekdays, 8am–5pm New York time (`crons` in `wrangler.jsonc`). shopVOX's list call can't filter by "changed since", so each check reads the sales orders dated in the last 120 days, 100 per call (about 2 calls). shopVOX's SO #, customer, title and due date win; the board's own steps, materials and notes are kept. An order typed in by hand with the same SO # is linked, not doubled. A closed, invoiced or void order leaves the board. The line under the buttons says when it last checked, or what went wrong; Settings & Help shows how many shopVOX calls were used this month. Last result is in `kv` key `sv_sync`, including the field names shopVOX sent (`fields`), for fixing the mapping in `svOrder()` if shopVOX names things differently.
- Stored in the `board_jobs` table (in the backup as `board_jobs`).

### Files (the shop's NAS)
The ReadyNAS shares show in the app under **Files**: browse, preview photos and PDFs, download, search, upload (also from a phone camera), new folders; the owner can rename and delete (folders only when empty). Each order can be linked to its folder (order → Files on the NAS → Pick a folder).

How it's wired (nothing on the router is opened):
- **Shop desktop (always on):** rclone in `C:\rclone` serves the shares GRAPHICS, ORDERS, SCANS, DOCUMENTS, EMBROIDERY and OTHER (`rclone.conf`: an `smb` remote `nasbox` with its own NAS login, and a `combine` remote `nas`) as WebDAV on `127.0.0.1:8080`. It runs as the Windows service **NAS for orders app** (NSSM, starts at boot, no sign-in needed). Log: `C:\rclone\rclone.log`. After changing the config or password: `C:\rclone\nssm.exe restart NASforOrders` (admin prompt).
- **Cloudflare Tunnel** `shop-desktop` (cloudflared service on the desktop) publishes it at `nas.thewhimsicalpig.com` → `http://localhost:8080`.
- **Cloudflare Access** app "NAS" lets only the service token "orders app" through, so the address can't be opened in a browser; people reach the files through the order app's own logins.
- **Worker settings:** `NAS_URL` (text), secrets `NAS_USER`, `NAS_PASS` (the rclone WebDAV login), `NAS_ACCESS_ID`, `NAS_ACCESS_SECRET` (the service token).
- **Pictures inside design files** are read by the app itself, straight from the NAS (only the few KB needed): CorelDRAW X4+ (a zip with `metadata/thumbnails/thumbnail.bmp` or page previews), older CorelDRAW (RIFF, the `DISP` part), and Office-style containers such as Wilcom EMB (each part is checked for a stored PNG/JPEG/bitmap). For a kind of file with no picture yet, the owner sees "See what's inside this file" (`/api/orders/files/inside?path=…`), a list of the file's parts to work out where its picture is.
- **Previews (optional helper):** `tools/nas-preview.ps1` runs on the desktop as the service **NASPreview** (NSSM, Windows PowerShell 5.1, settings in `C:\rclone\nas-preview.json`: server, shares, its own NAS login, and the wpapp login it checks). It asks Windows for the same picture File Explorer shows (photos shrunk to 1600px, CorelDRAW/Wilcom files when those programs are installed) and serves it on port 8081. Embroidery and CorelDRAW files (.emb, .cst, .cdr) are drawn with the shop's own **EMB Thumbnails** add-on (`EmbThumbnails.dll`, class `{0678313A-B65C-412B-B332-4A248F11483E}`): it's installed per Windows user, which a service can't see, so on start the helper finds it under `C:\Users\*\AppData\…\EMB Thumbnails\` (or `embDll` in the settings), copies it next to the script and calls it directly. For .emb/.cst the app asks the helper before reading the file itself. Version 5 (pictures never flipped) makes up to 4 at once and skips any file that takes over 10 seconds (the app also gives up after 15). It's published by the tunnel at `nas-preview.thewhimsicalpig.com` (added to the same Access app). Worker text variable `NAS_PREVIEW_URL`. Without it, photos open full size and other files just download.
- Previews are kept 30 days and opened files (up to 25 MB) 7 days in Cloudflare's cache, keyed by the file's last-changed time, so a changed file is fetched fresh.
- Folder lists are kept 3 minutes (uploads and changes refresh them right away). Search looks through the open folder and the folders inside it, up to 30 folders per search.
- If Files says it can't reach the NAS: check the desktop is on, and in Windows Services that "NAS for orders app" and "Cloudflared agent" are Running.

**Previews are made once and kept.** Every picture (Files and Designs) is saved the first time it's made, in the R2 bucket `whimsical-pig-thumbs` (binding `THUMBS` in `wrangler.jsonc`; free up to 10 GB), so it's never made again. A file's preview is kept under its last-changed time, so a changed file gets a new one. "No preview for this kind of file" is remembered too. Browsers keep each picture for a year. Without the bucket, pictures are kept in Cloudflare's cache instead (up to 30 days, and it can forget sooner). **Folders open at once**: each folder's list is kept on the device (`localStorage` `wp-fx-lists`, the last 150 folders, removed at log out) and shown straight away, then checked again quietly; the folders inside the open one are read ahead (8 at a time), and a folder starts loading as soon as the pointer or a finger touches it. **Make previews** (Files, top right) goes through the open folder and every folder inside it and makes all the missing previews, 3 at a time; Stop and start again any time, ones already made are skipped.

### Designs (the shop's design search)

The shop's own Design Search website (`EMBROIDERY\Organized\_SearchIndex`, started on the shop desktop by `start_search_hidden.bat` / `start_search_server.bat`, FastAPI on port 8000) is shown inside the app on the **Designs** page: search by words, unit, size or a photo, "Find similar", design details (size, stitches, sewing time, thread colors, what it shows, words on it), open/download its files, and a **Whole NAS** switch that searches every file name on the NAS. "Show in Files" opens the same folder in Files.

- **Wiring:** tunnel `shop-desktop` public hostname `search.thewhimsicalpig.com` → `http://localhost:8000`, added to the same Access app as the NAS (service token `orders app`). Worker text variable `SEARCH_URL` = `https://search.thewhimsicalpig.com`. The menu item appears once `SEARCH_URL` is set.
- **Same features as the search page on the shop PCs:** search with filters (file type, folder, item type, favorites), Pictures/List, browse folders, collections (open, rename, remove, print sheet), favorites, notes, right/wrong votes, pick several designs (zip, collection, move), move and rename (the file type never changes) with History & undo, upload a design, new folder, sort unsorted designs, abbreviations, searches that found nothing, recent searches and designs (on that device), "New uploads & updates". Designs without a picture of their own get one drawn by the shop computer's preview helper (EMB, CDR, PDF, photos).
- **What's passed on** (`/api/orders/designs/…`, list in `DS_PASS` in `src/worker.js`): looking, favorites, notes, votes and collections for anyone logged in; moving, renaming, undo, uploads, new folders, abbreviations, sorting and asking for an update only for people with "edit". The app sends the person's name as `X-User`, so it shows in History. Design pictures are kept by Cloudflare for a week.
- **If it says the search isn't answering:** the shop desktop is off, or Design Search isn't running there (run `start_search_hidden.bat` from `Y:\Organized\_SearchIndex`; its log is in `_SearchIndex\logs`).

## Discount & referral codes (Admin → Codes)
Codes for custom orders (Start an Order → shopVOX), not the online shop. Each code has what the customer gets (free text, like "10% off"), who it's for (an affiliate or partner, optional), an end date and a use limit (both optional), private notes, and an on/off switch.

- Customers type a code in **Discount or referral code** on the contact step and see right away whether it's good. A code link (`/order.html?code=WYATT10`, or `?code=` on any page) fills it in for them, remembered for 60 days.
- The code goes in the order summary, at the top of the shopVOX lead and in the lead's title ("· Code WYATT10"), so Kat takes the discount off when she prices the job. A code that isn't valid is still passed along, marked "not valid".
- Each code shows how many orders used it and which ones, a link to copy, and a printable **QR Sign** (`sign.html?code=…`).
- Codes are stored in the `promo_codes` table; the code used is saved on each order (`requests.promo`) and in the backup.

## No-pickup dates (Admin → Banners & Reviews → Banners)
Date ranges when nobody can pick up an order (for example the first week of January). On Start an Order, choosing pickup with a "needed by" date in a range shows a message right away and won't let the customer continue (shipping is fine). A heads-up shows under the pickup choice when a range is within about 75 days, and by the shop's pickup option within 30 days. The **No pickups** ready-made banner writes itself from the next range. Saved with the site settings as `nopickup` and sent in `/api/site`.


### Fix a problem / Keys & logins (Settings, owners only)
Owners can paste a new shopVOX key, NAS login, Design Search address or Microsoft app ID/secret in
**Settings → Fix a problem** and press **Save & test**. Keys saved there are kept in the D1 `kv` table
(`app_keys`), win over the Cloudflare secrets of the same name, and are never sent back to the page
(only the last 4 letters). **Use the old one** removes the saved key so the Cloudflare one is used again.
Every change is written to the Team log.

### Most-used products and materials
The first time an owner opens the app, it reads every past shopVOX sales order once (in the background,
up to 3,000) and counts how often each product and material was used. Orders already read are skipped,
so pressing **Read past orders from shopVOX** again only reads new ones.

### New sales order page and website orders
+ New Sales Order opens its own page (#new) with the menu still showing; Cancel or the menu goes back
(it asks first if something was typed). On Today, **Start Sales Order (filled in)** on a website order
opens that page with the website's answers matched to the same questions (order-config.js), plus name,
phone, email, needed-by date and notes. Their photos are added to the shopVOX order when it's made.
shopVOX "slow down" (429) answers while reading past orders make the app wait and carry on by itself.
