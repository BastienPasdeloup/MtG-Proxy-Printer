# MtG Proxy Printer

A static web app to print Magic: The Gathering proxies from a decklist, hosted on GitHub Pages:
**https://bastienpasdeloup.github.io/MtG-Proxy-Printer/**

## Usage

1. Pick the **decklist source** tab: **Archidekt**, **CubeCobra**, **Moxfield**, **MTGTop8**,
   **Precons** or **Manual entry**. Only the active tab is read, and the tab is remembered in the
   browser. Only the tabs that need one show an explanation, as plain text above their field
   (CubeCobra's two kinds of URL, the Moxfield steps, the precons' origin); the URL tabs and the
   manual entry show their field alone, with an example as placeholder.
   - **Archidekt** (`archidekt.com/decks/…`), **CubeCobra** and **MTGTop8**
     (`mtgtop8.com/event?e=…&d=…`) take the deck's URL. Pasting a URL from another site switches to
     its tab. A CubeCobra address may be either a drafted deck (`cubecobra.com/cube/deck/…`) or a
     whole cube (`cubecobra.com/cube/overview/…`, `/cube/list/…`, …). A deck belongs to a draft with
     one seat per drafter: the first seat is loaded, and `?seat=N` appended to the URL picks another one.
   - **Moxfield** decks cannot be read from their URL any more: Moxfield refuses requests coming
     through the CORS proxies (it asks for an API key) and allows no cross-origin request. Its tab
     (which a pasted Moxfield URL opens) gives the steps above its paste box ("Paste the decklist here"):
     1. on the deck's Moxfield page, **More** → **Download / Export**;
     2. **Copy for Moxfield** — the only one of its formats that keeps each card's set and collector
        number (`1 Sol Ring (SLD) 2560 *F*`; *Copy for Arena / MTGO / Plain Text* only copy names) —
        then paste the list in the box;
     3. optionally, the *As on the imported deck page* criterion (see **Preferred versions**) to
        print exactly the versions used on the page.
   - **Precons** lists the official preconstructed decks from [MTGJSON](https://mtgjson.com), all of
     them in a scrolling list (Commander decks by default; a type filter offers the others — theme decks, duel decks,
     Jumpstart, Secret Lair drops…, digital-only products left out), searched by deck name, set
     code or set name. A precon loads with each card's exact original printing (commander and
     sideboard included) and ticks **Tokens**: the tokens MTGJSON lists for the deck
     (recent decks only) come with their own printing, the others are found like any deck's
     tokens and taken from the deck's token set (`T` + its code, e.g. `TC13`) when Scryfall has it
     there. With a card language other than English, its cards come in that language whenever
     that printing was printed in it (older precons often were), or else per **Preferred versions**.
   - **Manual entry** takes a plain-text decklist, one card per line with its quantity; a blank
     line or a `Sideboard` line starts the sideboard.

   A pasted list with printings (Moxfield's or Arena's format) keeps each card's printing, like a
   deck page, and is grouped by card type like one. Foil / etched markers (`*F*`, `*E*`) are
   ignored, Moxfield's "Front / Back" double-faced names are read as `Front // Back`, and
   `SIDEBOARD:` / `MAYBEBOARD:` headers fill the sideboard and "Considering" boards. With the active tab's field empty, **Load Cards** offers to start an empty
   deck built card by card with the "+" tile.
2. Pick a **card language** (it starts on the interface language, see below), the **preferred
   versions**, and tick under **Also include** (a checklist like the print settings', one box per line) the
   sideboard, the "Considering" board and the **tokens** (and emblems)
   created by the deck's cards (unticked by default — they appear in their own category at the
   end of the grid, translated like any other card, and disappear automatically when their last
   producing card is removed). Including tokens also brings the **game-aid helper cards** the deck
   calls for: City's Blessing (ascend), The Monarch, the dungeons and their reward tokens
   (venture / initiative), Start Your Engines!, Energy Reserve ({E}) and a Storm counter card.
   Whatever this setting, the token category is always shown, with its own **+** tile to add
   tokens, emblems or game aids by hand (see step 3).
   The "Considering" board is read from Archidekt's *Maybeboard*, from a CubeCobra cube's
   *Maybeboard* (a CubeCobra deck has a sideboard instead) and from a pasted list's `MAYBEBOARD:`
   (or `Considering`) section.
   The **Sideboard** and **Considering** boxes are only shown when the deck actually has such a
   board: shortly after a deck URL is entered (or a list is pasted) the decklist is read in the
   background — that same read is reused by **Load Cards**, so nothing is fetched twice. Until then
   (and with nothing entered) only **Tokens** is offered, which is always available since tokens are
   not a board of the deck but are created by its own cards.
   **Preferred versions**, on its own row under the language, picks the printings in bulk: a
   sequence of criteria, tried in order for each card, then the fewest translations. Criteria are added from
   the *+ Add a criterion…* menu, removed with their ✕ and reordered by dragging one chip onto
   another; all of it is remembered in the browser.
   - Criteria: *Old frame / retro frame* (1993 and 1997 frames, original cards and retro
     reprints), *Full art* (full-art or borderless), *Alternate art* (an illustration other than
     the one most of the card's printings use), *First printing*, *Most recent printing*
     (released ones only), *As on the imported deck page* (the printing the deck page gives,
     offered only with Archidekt, CubeCobra, precons and pasted Moxfield / Arena exports, or a
     loaded list that has them), and *A specific set…*, which opens a popup listing every paper set
     (newest first, with its symbol, code and year; filtered by name or code as you type, Enter
     picks the first match): the chosen set becomes a criterion of its own, so sets can be added
     several times and placed anywhere among the other criteria.
     A card takes its printing from the first criterion it has one for — in the card language
     when it exists there, else in English with the translation overlay — so *Old frame* then
     *Double Masters* then *Full art* gives old-frame cards where they exist, else their Double
     Masters printing, else a full-art one; *As on the imported deck page* first keeps the
     deck's artworks, translated by overlay when they were never printed in the card language.
     Tokens only follow set criteria (the token translation overlay is calibrated on the modern
     token frame).
   - Cards no criterion matched get the fewest translations, with no setting: the most
     classic-looking printing in the card language, or, for a deck that gives each card's
     printing, that printing when it exists in the card language, else a printing in that
     language, else the deck's printing in English with the translation overlay. A *As on the
     deck page* fallback picked in an earlier version becomes a last *As on the imported deck
     page* criterion.

   The rules the list was built with (taken by **Load Cards** or **Update the list**) also pick
   the printing of cards added later with the "+" tile — even if the controls were changed since
   without updating — and a precon's own sets come after them, as for its cards. A second copy
   of a card already in the list takes, among the printings not used yet, the one these rules
   give, else the best-looking one left.
   The **Translator** dropdown only appears when the card language is not English, on the same
   line as the card language.
3. Click **Load Cards** — card images are fetched from [Scryfall](https://scryfall.com) in the chosen language.
   The **Print settings** box then gives, top right, the number of proxies to print and of pages
   (with the paper format): it follows the print settings below (both faces of double-faced cards
   or the fronts only, a page of backs per page with **Card backs** ticked).
   The page then splits in two: the cards take the right two thirds, and the left third holds
   the edit box, the print settings and the legend (the start page only shows the load box). That
   column follows the cards as they scroll: when taller than the window, it scrolls along until its
   end shows, then stays there (the same way back up); on narrow screens
   everything goes back to one column, the cards right under the edit box.
   Once a list is loaded, the source tabs give way to **Edit the whole list**: the same options
   (card language, translator, preferred versions, and under **Also include** the tokens and,
   when the list has them, the sideboard and "Considering" boards) now apply to the loaded list, with **Update the list** instead of **Load
   Cards**. The list is rebuilt from its current state, in the order the cards have on the page
   (cards added with "+" stay where they are) — cards added, removed or recounted by hand are
   kept, each card goes back to its deck-page printing before the options apply, tokens found
   from the cards are collected again (tokens added by hand stay) — so printings and translated
   texts picked card by card are worked out again. When only **Also include** boxes were
   changed, nothing is rebuilt: an unticked board leaves the list and comes back, after the main
   deck, when ticked again; ticking **Tokens** adds the missing tokens (a precon's own ones come
   back), unticking it removes the tokens found from the cards (those added by hand stay); with
   tokens included, cards coming back bring their tokens and tokens of cards that left go. Clicking the site
   title goes back to the start page (after a confirmation, since the loaded list is dropped;
   what was entered in the source tab stays).
   A **+** tile at the end of the grid lets you add extra cards by name (with autocompletion),
   typed in English or in the card language: suggestions mix both (localized names show their
   English name alongside), and a localized name resolves to its card ("Foudre" → Lightning Bolt).
   Adding a card already in the list creates a second entry on a **different printing** (so you get
   two artworks); if you instead pick a printing another copy already uses, the version picker flags it
   (⚠, "already added" in its tooltip) and selecting it merges the two copies back into one.
   The token category has its own **+** tile: type a token name (autocompleted among tokens,
   emblems and dungeons, in English or in the card language — since tokens are hardly ever printed
   in other languages, localized names come from the app's own creature-type and game-aid
   vocabulary, e.g. "Soldat" → Soldier) and, when several tokens share it (there are a dozen "Soldier" tokens),
   pick the right one from their thumbnails.
   Every thumbnail, in both pickers, carries the badge the card will get once picked (✓, **T**,
   **MT** or **EN**, see the legend): telling official translations from machine ones only needs
   a dry run of the translation, nothing is machine-translated before a version is chosen. Tokens added this way stay in the list even when no
   card producing them is left.
4. Adjust the deck: remove cards, change quantities, pick another printing with the version button
   under each card — it opens the thumbnails of the chosen language's printings and the English
   ones (translated on the fly when selected), sorted by release date (double-faced cards flip with the arrows
   button at the bottom right of the image). Translated cards show a pencil cursor — click the
   card to edit its name, type line and text manually (only the fields painted on that card
   are offered).
5. Click **Generate Proxies** — downloads a PDF with 9 cards per page, with the
   cards' rounded corners squared off for a clean cut: the corner is filled, in the image itself,
   with the card's border right next to it (black, white, or the artwork on borderless frames), so
   nothing shows where four cards meet, with or without cut lines. The **Print settings** box
   in the left column, with the button, sets what is printed (all remembered in the browser):
   - **Paper** and **Card size** sit side by side, then the options below.
   - **Paper**: A4 (default) or US Letter. The 3 × 3 grid stays centered on either; on Letter the
     cut marks are shortened to keep clear of the narrower top and bottom margins.
   - **Card size**: 62 × 87 mm (default), slightly under a real card so the proxy slides into
     *perfect fit* inner sleeves, or 63 × 88 mm, the size of a real Magic card.
   - **Cut lines** (on by default): cut marks around the grid and thin grey lines between adjacent
     cards.
   - **Card backs** (off by default): each page of cards is followed by its page of backs, to print
     double-sided **flipping on the long edge** — the backs are mirrored left ↔ right so each one
     lands behind its card. Cards get the regular Magic back, double-faced cards their other face
     (no cut lines are drawn on the backs, where a slight misalignment would show them).
   - **Both faces of double-faced cards** (on by default, only shown when the deck has some): their
     back face is printed too, as a separate card, or behind the front with **Card backs**. Unticked,
     only the fronts are printed (with the regular Magic back behind them with **Card backs**).
   Print at **100% scale** (no "fit to page").
   Every dialog can be dismissed with its **✕** or the **Escape** key, which cancels the action.

Nothing is stored server-side — the app has no backend and keeps everything in the page, so it warns
before you leave once a deck is loaded.

The top-right buttons, after *Star on GitHub*, end with a **⚔️** icon (the FaB Proxy Printer sword), a
link to the sister site for [Flesh and Blood](https://bastienpasdeloup.github.io/FaB-Proxy-Printer/).

## Interface language

The interface itself is available in the same eleven languages as the cards (English, French, German,
Italian, Spanish, Portuguese, Japanese, Korean, Russian, Simplified and Traditional Chinese). Pick one
with the **flag button** at the top right, next to *Report issue*; it is remembered in the browser's
local storage. On a first visit the browser's preferred language is used when it is one of the eleven,
and English otherwise. The **card language** follows the interface language, until you pick one
yourself in its dropdown — from then on the two are independent.

Translations live in `i18n.js` (`STRINGS[lang]`, one flat key → string map per language, falling back
to English for any missing key). Static markup is annotated with `data-i18n` / `data-i18n-html` /
`data-i18n-title` / `data-i18n-placeholder`; strings built in JS go through `t("key", { placeholders })`.
Adding a language means adding an entry to `UI_LANGS` and a block to `STRINGS`.

## Language fallback

Every card ends up in the chosen language:

- If the card exists in the chosen language, a scan of a real printing is used, preferring
  classic-frame versions over promos/showcase/Universes Beyond (green ✓ badge). Scans are
  verified: when Scryfall wrongly attached the English image to a localized print (it happens),
  the app detects it by comparing the text box with the English scan pixel-wise and applies
  the translation overlay instead.
- Otherwise the English scan is used and its **name, type line and text box** are repainted with the
  translation. Each repainted box picks up the color of the frame area it covers (a dark title bar
  gets a dark box with light text, not a cream rectangle). The translation is resolved in this order:
  1. official printed text from Scryfall's localized print data (blue **T** badge),
  2. official Gatherer translations via api.magicthegathering.io (blue **T** badge),
  3. machine translation — an MtG-aware AI translator (default), Google Translate, Microsoft Translator or MyMemory, selectable in the UI —
     with official type-word vocabulary (orange **MT** badge).
- Split cards, adventure cards, planeswalkers, sagas and tokens/emblems get dedicated overlay
  layouts (split cards are shown rotated; planeswalkers keep their loyalty count visible; sagas
  translate the reminder and chapter text in the left column). Old (pre-2003) frames get their own
  geometry too. Cards with other non-standard frames (classes, flip cards…) keep the English scan
  when no localized print exists (gray **EN** badge) — the overlay geometry would not match.

## Low-resolution scans

Some printings only exist as a low-resolution scan on Scryfall. Those would print blurry, so they
are automatically enhanced — sharpened at native resolution (a fine + a wider unsharp mask, aimed at
the small rules text), **upscaled 3×**, then sharpened again — and flagged with a purple **HD** badge
under the language badge. Click the badge to switch back to the original image (**LR**), and again to
re-enhance it.

Some scans (notably old French dual lands) show the card inset on a solid colored background instead
of bleeding to the edge; that thin colored border is detected and cropped away so the card fills the
image (black/white borders and full-art edges are left alone).

## Technical notes

- Pure static HTML/CSS/JS, no build step, no backend. `i18n.js` must be loaded before `app.js`. PDF generation via [jsPDF](https://github.com/parallax/jsPDF).
- Scryfall's API is called directly from the browser (CORS-enabled), and so is CubeCobra's public
  cube API (`/cube/api/cubeJSON/…`). Archidekt, MTGTop8 and CubeCobra's deck exports do not allow
  cross-origin requests, so those decklists are fetched through public CORS proxies (corsproxy.io,
  r.jina.ai, allorigins.win, codetabs.com — tried in order). If all proxies are down, use the
  **Manual entry** tab. Moxfield is never fetched: its API answers requests from hosting networks, such as
  these proxies, with a 403 asking for an API key.

## Legal

Unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed by Wizards.
Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.
Card data and images courtesy of Scryfall.
