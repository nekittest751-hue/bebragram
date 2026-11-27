# BazaM Messenger

BazaM is a responsive web messenger built with Node.js, Express, PostgreSQL and vanilla HTML/CSS/JavaScript.

## Features
- Account registration and login with hashed passwords and HTTP-only session cookies
- Editable profile: display name, username, short bio and avatar
- Direct messages with near-real-time updates via Server-Sent Events (SSE)
- Public groups and channels, discovery and invitations
- Message search, edit and delete
- One-to-one audio and video calls using WebRTC, with HTTP/SSE signaling
- Responsive dark interface for desktop and mobile
- No WebSocket dependency

## Stack
- Node.js 20+
- Express
- PostgreSQL
- bcryptjs + JWT cookies
- WebRTC + STUN
- SSE for updates and call notifications

## Local development
1. Create a PostgreSQL database.
2. Copy `.env.example` to `.env` and set `DATABASE_URL` and `JWT_SECRET`.
3. Install dependencies with `npm install`.
4. Start with `npm start`.
5. Open `http://localhost:3000`.

## Environment
- `PORT`: HTTP port (Render injects this automatically)
- `DATABASE_URL`: PostgreSQL connection string
- `JWT_SECRET`: random secret, at least 32 characters in production
- `COOKIE_NAME`: session cookie name (defaults to `bazam_token`)

## Render
This repo includes a `render.yaml` Blueprint for a single Node web service and PostgreSQL database in Frankfurt. Review the plan before applying it.

Free Render web services spin down after inactivity. Free Render Postgres expires 30 days after creation. Use a paid persistent database for real user conversations before inviting people to use the service.

## Calls
Calls are currently one-to-one and require browser permission for microphone/camera. The application uses a public STUN server. Some networks require a TURN relay, which is not included in this MVP. Group calls are not implemented yet.
