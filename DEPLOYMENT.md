# Netlify deployment

The public website and admin console are separate Next.js apps in this repository. Deploy them as two Netlify sites connected to the same GitHub repository:

| Netlify site | Base directory | Build command |
| --- | --- | --- |
| Public website | Repository root | `npm run build` |
| Admin console | `admin-console` | `npm run build` |

Let Netlify detect Next.js for both sites; leave the publish directory unset. Add each site's environment variables in Netlify and redeploy after changing them.

## Supabase

1. Run [`supabase/schema.sql`](./supabase/schema.sql) in the Supabase SQL Editor.
2. Set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` on both Netlify sites.
3. In Supabase Authentication, disable public signups and create the intended admin user.
4. Authorize that user in the SQL Editor:

   ```sql
   insert into public.admin_users (user_id)
   select id from auth.users where email = 'admin@example.com'
   on conflict do nothing;
   ```

The admin console is the root page of the separate admin site. Set `NEXT_PUBLIC_WEBSITE_URL` on that site to the public website URL. Only users listed in `public.admin_users` can access admin data.

Keep Supabase service-role and email-provider keys in Supabase Edge Function secrets; never add them to either Netlify site's frontend environment.

## Email one studio copy of each new enquiry (no Resend)

The public form reports success when Supabase saves the submission. The same
database insert queues one email to the studio; it does not send a visitor
auto-reply. An email error never changes a saved inquiry or its unread status.
The migration deliberately does not queue old rows.

1. Apply both inquiry migrations in order (first `inquiry_permissions`, then
   `inquiry_email_queue`). Verify the public form and signed-in admin inbox.
2. Authorize a studio-controlled Gmail **sender** with the send-only
   `https://www.googleapis.com/auth/gmail.send` OAuth scope and offline access.
   Use a separate sender and destination inbox so the copy arrives as an incoming email.
   An external OAuth consent app still in Testing has seven-day refresh tokens;
   verify durable consent before production. Enter `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`,
   `GMAIL_REFRESH_TOKEN`, `GMAIL_SENDER_EMAIL`, and `INQUIRY_TO_EMAIL` in Supabase
   Edge Function secrets. Use a studio-approved destination for this environment.
   Do not put Google credentials in frontend variables, docs, or chat.
3. Generate a random worker secret (at least 32 characters). Set
   `INQUIRY_WORKER_SECRET` in Edge Function secrets and store the same value
   as `inquiry_worker_secret` in Supabase Vault. Deploy `deliver-inquiry-copies`.
   The function checks the dedicated secret before interacting with the database or
   Gmail. Keep staging private while using real email, or use an isolated controlled
   test inbox with synthetic submissions.
4. Enable `pg_cron` and `pg_net`. In Vault set `inquiry_project_url` to this project's
   URL and `inquiry_gateway_key` to its gateway-compatible publishable key if JWT
   verification is enabled. Test that the gateway admits the cron request while
   the function rejects every call without the worker secret. The publishable key
   alone is never accepted as authorization.
5. Install the job below. Dedicated secret headers are briefly readable in the
   internal pg_net queue by database login roles; limit database access and rotate
   the worker secret if it is ever exposed. Do not use the service-role key in
   the cron job. Do not copy an active production job or its secrets into staging.

   ```sql
   select cron.schedule('dispatch-studio-inquiry-copies', '* * * * *', $job$
     select net.http_post(
       url := (select decrypted_secret from vault.decrypted_secrets where name = 'inquiry_project_url')
         || '/functions/v1/deliver-inquiry-copies',
       headers := jsonb_build_object(
         'content-type', 'application/json',
         'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'inquiry_gateway_key'),
         'x-inquiry-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'inquiry_worker_secret')
       ),
       body := '{}'::jsonb,
       timeout_milliseconds := 45000
     )
     where exists (
       select 1 from inquiry_private.email_queue
       where (status = 'pending' and next_attempt_at <= now())
          or (status = 'sending' and touched_at < now() - interval '5 minutes')
     );
   $job$);
   ```

6. Submit one synthetic inquiry. Verify the row is unread in the admin inbox and
   that one full copy arrives in the agreed mailbox, with the visitor as Reply-To.
   Verify re-running the job does not send it again. Gmail acceptance alone does
   not establish inbox delivery. Only after verification enable the live worker.
   Retire any old inquiry mail function rather than running both workers.

To pause delivery without stopping form submissions, run
`select cron.unschedule('dispatch-studio-inquiry-copies');`. Inspect
`inquiry_private.email_queue` for `failed` and `uncertain` jobs. Check the recipient
inbox and sender's Sent folder before any manual resend; neither timeouts nor
uncertain results are automatically retried. Rate limits retry with bounded backoff.
