# No Bull Bingo

Bingo for anyone sitting through a speech. A game from Allcow Trading Company Ltd: original thinking, no bull.

- Live at https://nobullbingo.com
- The game is one file, index.html, with manifesto.html and privacy.html beside it. No build step.
- api/signup.js sends newsletter sign-ups to Mailchimp (Presentation Guru Newsletter, double opt-in, tags no-bull-bingo and no-bull-bingo-host). It needs MAILCHIMP_API_KEY in Vercel. Redeploy after adding or changing it.
- Tests: `node tools/test_site.js` (needs Node and Playwright). It runs the site, the sign-up function and a multiplayer game against stand-ins for Mailchimp and Supabase, so it sends nothing.
- Hosted on Vercel (project: nobullbingo), deployed from this repository's main branch.
