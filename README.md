# Skill Bridge

Skill Bridge is a small full-stack skill-sharing app. Its browser UI is served by a dependency-free Node.js backend, and profiles, chat messages, course certificates, session logs, and safety reports are stored on the server in a JSON data file.

## Requirements

- Node.js 20 or newer

## Run locally

```powershell
npm start
```

Open [http://localhost:3000](http://localhost:3000). For development with automatic server restarts, use `npm run dev`. Set the `PORT` environment variable to use a different port.

The server creates `data/skillbridge.json` on first run. This file is excluded from Git. Back it up to preserve locally stored app data.

## Render deployment

The repository includes a Render Blueprint in `render.yaml`. In the Render dashboard, create a new Blueprint from `grihithag/SkillBridge` and deploy the `skillbridge-grihithag` service.

This Blueprint uses Render's free web-service plan without a persistent disk. App data and uploaded files can be lost when the service restarts or redeploys. The demo has no administrator configured, so marksheet submissions will remain unreviewed. Do not upload real marksheets or sensitive records.

## API

- `GET /api/health` — server health
- `GET /api/users?search=&category=` — list and filter profiles
- `POST /api/users` — create a profile
- `PUT /api/users/:id` — update a profile
- `DELETE /api/users/:id` — delete a profile and its messages/certificates
- `GET /api/users/:id/matches` — find matching profiles
- `GET /api/users/:id/messages` — list messages for a profile
- `POST /api/users/:id/messages` — save a message (`{ "text": "..." }`)
- `GET /api/certificates` — list course completions
- `POST /api/certificates` — record a completion (`{ "userId": "...", "skill": "..." }`)
- `GET /api/sessions` — list session logs
- `POST /api/sessions` — record a session with teacher, learner, skill, date, duration, and optional notes
- `POST /api/reports` — submit a safety report with category, reported profile, details, and optional reporter/date
- `POST /api/auth/register` and `POST /api/auth/login` — create a student account or sign in
- `POST /api/auth/logout` and `GET /api/auth/me` — sign out or get the current account
- `POST /api/marksheets` — upload a private PDF, JPG, or PNG marksheet (maximum 5 MB)
- `GET /api/marksheets` — list the signed-in student's own submissions
- `DELETE /api/marksheets/:id` — delete an owned submission and its file
- `GET /api/marksheets/:id/file` — access a document as its owner or an administrator
- `GET /api/admin/marksheets` — administrator-only review queue
- `POST /api/admin/marksheets/:id/review` — administrator marks a submission verified or rejected

The app imports profiles from the old browser `localStorage` once when the server has no profiles. The AI assistant remains a local demo response and does not call an AI service.

Session logs store details only; there is no audio or video recording. Report categories include harassment or bullying, inappropriate messages or content, discrimination or hate speech, threats or safety concerns, spam or scams, impersonation or fake profiles, and other. Reports are write-only through the public API and are not listed in the UI; this demo has no moderation workflow.

## Marksheets administrator

Set both administrator environment variables before starting the server. The configured account is created or refreshed on startup:

```powershell
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "use-a-unique-password-of-at-least-12-characters"
npm start
```

Students register from the Verification section. Uploaded documents are stored under `data/marksheets/`, outside the server's static-file routes. Files are limited to PDF/JPG/PNG, checked against their file signatures, and accessible only to the owning account or an administrator. Login sessions use HttpOnly, SameSite cookies and expire after 12 hours; restarting the server signs users out.

This project remains a local/demo starting point, not a fully hardened student-records service. It has no email verification, password recovery, account deletion, audit log, or production database. Reports have no moderation workflow. Profiles, messages, and session logs are shared by everyone using the same server. For real student records, deploy only over HTTPS, restrict and back up the data directory appropriately, and meet applicable education/privacy requirements. Do not use this app for emergency reporting.

## Test

```powershell
npm test
```
