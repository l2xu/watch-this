# PocketBase Self-Hosting Guide

This directory contains everything you need to run your own backend for WatchThis!

## Setup in 3 Steps

### 1. Download & Run PocketBase

```bash
# Download from https://pocketbase.io/docs/
./pocketbase serve
```

Open the Admin UI at `http://127.0.0.1:8090/_/` and create an admin account.

### 2. Import the Schema

In the Admin UI, go to **Settings → Import collections**, paste the contents of
[schema.json](./schema.json) and confirm the import.

This creates all required collections with the correct fields and API rules:

- `users` — extended user profiles (username, onboarding_completed, public_keys)
- `friend_requests` — pending/accepted/rejected friend relationships
- `link_recommendations` — YouTube video recommendations between friends

## End-to-End Encryption

The video link and message of a recommendation are encrypted in the extension
before they are sent. The server, and anyone with admin access to it, only sees
who sent a recommendation to whom, when, and whether it was seen or liked.

- `users.public_keys` lists the public key of each browser a user is signed in
  on (at most 5). Private keys never leave the browser.
- `link_recommendations.payload` holds the encrypted link and message.
- The create rule of `link_recommendations` refuses records with a plain-text
  `url` or `message`.
- `url` and `message` are only kept so recommendations sent by older versions
  stay readable. Delete both fields once all users have updated: this removes
  the remaining plain text from the database.

A browser can only read recommendations sent after it was set up. After a
reinstall or on a new browser, older recommendations are no longer shown.

### Upgrading an Existing Instance

Do not import `schema.json` over a running instance: add the fields by hand, in
this order.

1. Add a JSON field `public_keys` (max size 5000) to `users` and a JSON field
   `payload` (max size 20000) to `link_recommendations`.
2. Publish the new extension version.
3. Once most users have updated, set the create rule of `link_recommendations`
   to the one in `schema.json`. Older versions can no longer send from then on.
4. Later, delete the `url` and `message` fields of `link_recommendations`.

### 3. Point the Extension at Your Instance

```bash
cp .env.example .env
# Then edit .env and set:
# VITE_POCKETBASE_URL=http://127.0.0.1:8090
```

Then rebuild the extension:

```bash
npm run build        # Chrome
npm run build:firefox  # Firefox
```

## Google OAuth (optional)

If you want Google Sign-In to work, configure an OAuth2 provider in **Settings → Auth providers → Google** with your own Google Cloud credentials.
