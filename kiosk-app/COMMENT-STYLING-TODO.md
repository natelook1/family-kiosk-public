# Photo-comment styling — colour batch of work

Scope for the next batch: colour-code the photo comment by the authoring contact's
colour, **and** add an admin-adjustable comment-only size control. Tracked together
because both touch the same caption render path in `KioskScreen.jsx` and the same
admin surface.

Client ask that kicked this off: "enlarge the font on the picture comments" +
"explore colour-coding the comment by the contact's colour".

---

## Already shipped (2026-09-01) — do not redo

Comment font bumped from too-small default to a sensible floor, in both render
sites in `src/components/KioskScreen.jsx` (normal mode ~L291, accessibility mode
~L320):

| | before | after |
|---|---|---|
| size   | `text-sm` (14px)  | `text-xl` (20px) |
| weight | `font-light`      | `font-normal` |
| pill   | `rounded-full px-5 py-2` | `rounded-3xl px-6 py-3 max-w-[85%]` |
| wrap   | single line       | wraps, `leading-snug` |

This `text-xl` is now the **baseline**; the size control below multiplies it.

---

## Part 1 — comment-only size control ("scale option")

### Why not the existing control
`kiosk_settings.font_scale` already exists and is wired end-to-end:
- admin: `admin-ui/src/components/KioskSettings.jsx` ~L537 "Text size" dropdown
  (Small/Normal/Large/Larger/Largest → 0.9 / 1.0 / 1.25 / 1.5 / 2.0)
- backend: `backend/api/src/index.ts` — column `font_scale REAL DEFAULT 1.0`
  (clamped 0.8–2.0, L948), returned by the tablet sync at L804 / L924
- APK: `kiosk-apk/.../KioskJsInterface.kt` L127 applies it as
  `webView.settings.textZoom` (80–200%) — scales **ALL** WebView text.
- `KioskScreen.jsx` itself never reads `settings.fontScale` — the browser
  preview is unaffected; only the APK zoom does anything.

That control is global (whole UI) and the client wants comments bigger *without*
necessarily blowing up the clock/greeting/contact names. So add a **separate**
per-comment scale that stacks on top of the `text-xl` baseline.

### Backend (`backend/api/src/index.ts`)
1. Migration near the other `kiosk_settings` ALTERs (~L200):
   ```
   try { db.exec(`ALTER TABLE kiosk_settings ADD COLUMN comment_font_scale REAL NOT NULL DEFAULT 1.0`) } catch {}
   ```
2. Clamp + persist in the settings upsert (mirror `fontScale` at L948, L952-L972):
   `const commentFontScale = Math.min(2.0, Math.max(1.0, Number(body.commentFontScale ?? 1.0) || 1.0))`
   (floor 1.0 — never smaller than the new baseline).
3. Include `commentFontScale: (settingsRow?.comment_font_scale ?? 1.0)` in every
   place `fontScale` is surfaced: tablet sync (L804, L924), settings GET (L1012),
   device-storage report path if relevant (L1699).

### Admin UI (`admin-ui/src/components/KioskSettings.jsx`)
- New row right below "Text size" (~L548):
  ```
  Photo comment size  [ Normal | Large | Larger | Largest ]
                       1.0      1.25   1.5      2.0
  ```
  `set('commentFontScale')(Number(e.target.value))`
- Make sure `commentFontScale` is in the form state / defaults and the
  `updateKioskSettings` payload (check `admin-ui/src/api/patients.js`).

### Kiosk (`kiosk-app/src/components/KioskScreen.jsx`)
- `const settings = { ...DEFAULT_SETTINGS, ...patient.settings }` — add
  `commentFontScale: 1.0` to `DEFAULT_SETTINGS` (~L14).
- Both caption `<p>` elements: drop the literal `text-xl`, drive size via style so
  the scale is a clean multiply on the 20px baseline:
  ```jsx
  <p
    className="text-white font-normal text-center leading-snug"
    style={{ fontSize: `${20 * (settings.commentFontScale ?? 1)}px` }}
  >
    {photos[currentSlide].caption}
  </p>
  ```
- Leave `max-w-[85%]` / `rounded-3xl` / padding as-is (padding in rem already
  scales reasonably; revisit only if 2.0 looks cramped).
- Interaction with APK global zoom: `textZoom` compounds with the inline px, so at
  global "Largest" (2.0) + comment "Largest" (2.0) the comment is 4x. That's
  acceptable (extreme + opt-in on both), but note it in the admin help text:
  "stacks on top of Text size".

---

## Part 2 — colour-code comment by contact colour

### Blocker: photos have no author
`photos` table = `photo_id, patient_id, url, thumbnail_url, caption, sort_order`.
Captions are free text typed in `admin-ui/src/components/PhotoManager.jsx`
(`PUT /webhook/admin/photos/caption`), attributed to nobody.
Contacts already carry `contacts.color` (used by `contactColor()` in
`KioskScreen.jsx` L10 for the call buttons) — so the colour source exists; the
missing half is *which contact a comment belongs to*.

### Decision needed before building
Pick the attribution model (was deferred in the 2026-09-01 session):
- **A — explicit author (recommended):** `photos.author_contact_id TEXT`, a
  contact picker in `PhotoManager` beside the caption input. Robust, matches
  "by contact".
- **B — parse `"Name: text"` prefix:** no schema change, fragile on typos / no
  match. Only if A is too heavy.

### If A (explicit author)
1. **Backend** (`backend/api/src/index.ts`):
   - `try { db.exec(`ALTER TABLE photos ADD COLUMN author_contact_id TEXT`) } catch {}`
   - `PUT /webhook/admin/photos/caption` (L686) — also accept + store
     `authorContactId` (nullable). Consider a dedicated
     `PUT /webhook/admin/photos/author` if cleaner.
   - Add `author_contact_id AS authorContactId` to the photos SELECT in the
     tablet sync (~L385) and admin photos list (~L600, L775).
2. **Admin UI** (`admin-ui/src/components/PhotoManager.jsx`):
   - `CaptionInput` row (L31-48) gets a small contact `<select>` — options from
     the patient's contacts, plus a blank "— no one —". Auto-save on change like
     the caption does on blur. Needs the contacts list passed into
     `PhotoManager` (currently only gets `patientId, photos` — thread `contacts`
     from `PatientDetail.jsx`).
3. **Kiosk** (`kiosk-app/src/components/KioskScreen.jsx`), both caption blocks:
   ```jsx
   const photo   = photos[currentSlide]
   const author  = contacts.find(c => c.contactId === photo?.authorContactId)
   const pillTint = author ? contactColor(author, contacts.indexOf(author)) : null
   ```
   - `contactColor` returns a Tailwind class (`bg-rose-500` …) OR a raw hex
     (`contact.color`). Normalise: if it starts with `#`, use as inline
     `backgroundColor`; else map the class. Simplest: a small
     `colorToHex(contactColorValue)` lookup keyed on the 8 `AVATAR_COLORS`
     classes + passthrough for `#…`.
   - Apply as a **left border accent + slightly tinted bg**, keeping text white
     on dark for legibility:
     ```jsx
     <div
       className="rounded-3xl px-6 py-3 max-w-[85%] border-l-4"
       style={{
         background: pillTint ? `${hex}26` : 'rgba(0,0,0,0.6)',   // 26 = ~15% alpha
         borderColor: pillTint ? hex : 'transparent',
       }}
     >
     ```
   - Fallback (no author) = today's plain `bg-black/60`, no border.
4. **Consistency:** the `CallRequestBanner` / accessibility picker already call
   `contactColor` — reuse the same normalise helper, don't fork colour logic.

### Open questions for the batch
- Show the author *name* in the pill too (e.g. "— Sarah") or colour only?
- What colour when the caption exists but no author is set — plain (current) or
  a neutral grey accent?
- Accessibility mode uses the same pill; confirm the tint still passes contrast
  at the larger sizes.

---

## Ship / deploy notes
- `kiosk-app` auto-deploys to `family-kiosk.example.com` (Cloudflare Pages) on
  push to `master`. WebView picks it up on next reload (sync `reload` command or
  nightly restart). **No APK rebuild** for any of the above.
- `admin-ui` + `backend/api` deploy: see `deploy-backend.ps1` / repo AGENTS.md.
- Backend migrations are idempotent `ALTER … ` in try/catch — safe on redeploy.
- Local preview: `cd kiosk-app && npm run dev` → http://localhost:5174, enter a
  real tablet device ID. `.env.local` holds the kiosk `x-api-key`
  (`VITE_API_KEY`) so the Vite proxy to `family.example.com` authenticates.
  Browser runs in `DevFrame` (simulated tablet); `window.Android.*` no-ops, so
  the APK global textZoom is NOT exercised in preview — Part 1's inline px is.
