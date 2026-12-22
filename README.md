# Stremio Batch Downloader

Search free public-domain movies and series, pick a quality, and download
**full seasons or whole series in one click** — with a Stremio-style interface:
icon rail, featured banner, poster rail, portrait poster grid, and a Downloads view.

Download links are resolved Stremio-addon-style (`/api/streams/…`) from
Internet Archive open-licence collections, and posters/backdrops are enriched
in HD from TMDB. You can also queue your own direct http(s) links.
Up to 3 downloads run at once, with pause/resume (HTTP Range), cancel, and
per-file progress. Finished files can be saved straight to your device.

## Run locally

Requires Node.js 18 or newer (no dependencies to install):

```
node index.js
```

Then open http://localhost:7123/

Downloads are saved to the `downloads/` folder next to `index.js`.

## Deploy free (Render)

This repo includes a `render.yaml` blueprint. Create a free account at
render.com, choose **New → Web Service**, connect this repository, and deploy.
You get a free `*.onrender.com` URL with HTTPS. Note the free plan sleeps
after ~15 idle minutes (first visitor wakes it in about a minute) and its
disk is temporary, so download finished files promptly.

## Legal note

Only free/open-licence sources are used (Internet Archive open collections
and public-domain titles, e.g. *Night of the Living Dead*). Please only
download files you have the right to download, and support official releases.
