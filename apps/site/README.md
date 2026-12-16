# Pagadora demo site

One static page for the cohort: the pitch, a click-through of the phone app's screens, the one-minute demo video, and how the escrow program works. No build step: everything is in `public/`.

## Deploy to Cloudflare Pages

```sh
pnpm --filter @pagadora/site run login            # once: opens a browser to sign in to Cloudflare
pnpm --filter @pagadora/site run create-project   # once: creates the "pagadora" Pages project
pnpm --filter @pagadora/site run deploy           # every update
```

The site is live at https://pagadora.pages.dev.

`create-project` was needed once and is done. It passes `--force` and runs outside the repo on purpose: without them, wrangler 4.170 turns the project into a Cloudflare Worker at an address that includes the account name, and rewrites this folder's `package.json`. Later deploys don't need either. A custom domain can be attached later in the Cloudflare dashboard under the project's Custom domains.

Preview locally with `pnpm --filter @pagadora/site run dev`.

## Updating the media

- `demo.mp4`: the demo video, recorded with Playwright from the phone app with simulated wallet and server replies, converted to H.264.
- `*.webp`: phone screens cut from that video (520 × 1125), plus `shop.webp` from a screenshot of the Streaming category.
- `poster.jpg`: the video's poster frame.
