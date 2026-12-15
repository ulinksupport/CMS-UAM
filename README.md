# CMS-UAM: Ulink Assist Myanmar case management system

One place where a Myanmar agent opens a case and sees every Freshdesk ticket, email and note for it in time order. Viber conversations join the same timeline once the Viber bot is live.

Agents can also reply from a case, change a ticket's status and close it. These go through the Worker to Freshdesk, are switched on in the database (`cms_sync_state`, key `write_settings`) and are all logged in `cms_fd_writes` (the "Sent from the CMS" page). The reply address is never chosen by the browser: it follows the insurer's rule in `write_settings.mailboxes`. Tickets left without an answer 7 days after the third reminder are closed by n8n "[LIVE] MM CMS - 3 - Close Tickets After Third Reminder".

## How it fits together

```
Freshdesk -------------> n8n "[DEV] MM CMS - 1 - Freshdesk Sync" --> Supabase MyanmarDB (cms_ tables)
                                                                          ^
Agent's browser --> dashboard (Vercel) --> /api --> Worker (Cloudflare) --+
```

| Folder | What it is |
| :-- | :-- |
| `dashboard/` | Static page: login, case list, case view. No build step |
| `worker/` | API: checks the agent's login, then calls the `cms_api_*` database functions |
| `docs/` | Notes for whoever maintains this |

The database tables and functions were created as Supabase migrations in MyanmarDB (names start with `cms_`). Most are copied into `supabase/migrations/`; the first tables and the linking functions as changed on 13 Dec are live only.

## Login

Agents sign in with their Viber dashboard account (the `agents` table in MyanmarDB). Five wrong passwords lock the account for 15 minutes.

## Run the tests

```
npm test
```

Needs Node 20 or newer. No packages to install.

## First deploy

Same routine as the Viber bot.

1. Create the Vercel project by hand: Import Git Repository, Framework "Other", Root Directory `dashboard`, no build command.
2. Put its short production address in `worker/wrangler.toml` as `ALLOWED_ORIGIN`.
3. `npm test`, commit, then `npx wrangler deploy -c worker/wrangler.toml`.
4. Set the two secrets:
   - `npx wrangler secret put SUPABASE_SERVICE_KEY -c worker/wrangler.toml`
   - `openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET -c worker/wrangler.toml`
5. Put the Worker's `workers.dev` address in `dashboard/vercel.json`, then redeploy the dashboard with the deploy-dashboard script (copy without Git history).
6. Check: `/health` on the Worker returns `{"ok":true}`, and `/api/me` through the Vercel address returns 401 before login.

The Worker answers 500 `not_configured` until both secrets exist. That is intended.

## Data rules

- Bank account, bank holder, bank name and branch, NRC and date of birth fields are removed before anything is saved. They must stay out.
- No member data in this repo, in commit messages or in issues.
- Open the hosted dashboard inside the VDI only.
