# Phase 4 plan: dashboard UI

Approved by the user on 2026-12-19, including the packages below.

## Decisions

- Two parts: 4a (UI and Ignore), then 4b (Explain end to end). The Phase 4 acceptance e2e closes in 4b, because no `explain_finding` job exists yet.
- Only approvers and admins may ignore a finding. The reason is stored in the audit log only.
- 4a includes a small admin Users page.
- Explanations are shown as plain text.
- Explain limits: 20 turns, $1, 10 minutes, counted in the daily budgets. It reads the original run's commit.
- CSP is nonce-based. An ignore doesn't carry over to later runs and can't be undone in Phase 4.
- Assumed, not yet confirmed: the web app and the API share one registrable domain (the session cookies need it).

## Look and layout

Copy the theme and layout of the `cmdb-ui` project:

- Colour tokens, radius, `.glass` and `.glass-sheen` panels and the page glow from its `globals.css`; dark by default, with a light toggle.
- Inter, Noto Sans Khmer and Geist Mono through `next/font`.
- Floating, icon-collapsible sidebar (15.5rem) with grouped navigation and the user menu at the foot; sticky glass header with breadcrumbs and the theme toggle; a page shell with title, description and actions.
- Not copied: tenant switcher, notifications, command palette, tour, setup coach, simulation badge.

Its components are shadcn `base-nova`, so the packages are `@base-ui/react`, `cn`, `class-variance-authority`, `lucide-react`, `shadcn` (for `shadcn/tailwind.css`), `tw-animate-css`, `next-themes`, `tailwindcss` and `@tailwindcss/turbopack`. These replace `radix-ui`, `clsx`, `tailwind-merge` and `@tailwindcss/postcss`. Toasts (`sonner`) are left out.

Also approved: `@tanstack/react-query` and `@xyflow/react`, added in the steps that first use them. Versions follow the repository's 7-day release-age rule.

## Pull requests

1. 4a-1 foundation: Tailwind, theme, components, app layout, placeholder pages, CSP with a nonce.
2. 4a-2 API client (with the env check, and the API origin in `connect-src`), login, role-based navigation and user menu, forced password change, one-at-a-time token refresh, e2e stack (MySQL and Redis in the `web-e2e` CI job). Routing on 403 `password_change_required` from other requests, and the Idempotency-Key retry helper, come with the first pages that fetch data (4a-4).
3. 4a-3 findings API: list, detail, ignore with a reason. The repository name on runs and the role map in `packages/shared` come with the first pages that need them (4a-4).
4. 4a-4 Repositories and Runs pages.
5. 4a-5 run detail: pipeline, live log over fetch-based SSE, findings.
6. 4a-6 Findings page and cards.
7. 4a-7 Audit log and Users pages.
8. 4b-1 Explain in the API (schema change: `RunType.explain_finding`, `Run.findingId`, `FindingExplanation`).
9. 4b-2 Explain in the worker, broker and sandbox.
10. 4b-3 Explain UI and the acceptance e2e.

## Security rules

- Finding text, logs and explanations are untrusted: React text nodes only, with bidi and zero-width characters shown as escapes. Never in `href`, `src`, `style`, `title` or `document.title`.
- Links are built only from our own data.
- The API enforces every role rule; disabled buttons are only a convenience. Pages are client-rendered.
