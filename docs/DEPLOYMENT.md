# Environments and deploys

| | Staging | Production |
| --- | --- | --- |
| Render Blueprint | `render.yaml` | `render.production.yaml` |
| Service / database | `zuri` / `zuri-db` | `zuri-prod` / `zuri-prod-db` |
| Address | https://zuri-32ei.onrender.com | set `BASE_URL` (custom domain) |
| Git branch | `main` | `production` |
| Mode | always `sandbox` | `sandbox` until the launch checklist is done, then `live` |
| Plan | free (sleeps when idle; database expires 30 days after it was created) | paid (always on, backups) |
| Deploys | after CI passes on a push to `main` | after CI passes on a merge into `production` |

## Shipping a change

1. Work on a branch and open a pull request into `main`. CI runs the type check, build, tests and dependency audit.
2. Merge it. Staging deploys automatically once CI passes. Check it on staging.
3. To release, open a pull request from `main` into `production`. It needs CI to pass and one approval.
4. Merge it. Production deploys automatically once CI passes. Migrations run before the new version takes traffic; if they fail, the old version keeps running.

`production` is protected: no direct pushes, no force pushes, no deletion. `main` blocks force pushes and deletion.

## Rolling back

Render Dashboard > `zuri-prod` > Events: pick the last good deploy and choose **Rollback**. Then revert the bad change on `main` and promote again, or the next promotion will bring it back. Migrations are not rolled back automatically, so write them so the previous version still works with the new schema (add columns before using them; drop them a release later).

## Creating production (once)

Needs a payment card on the Render account.

1. Render Dashboard > Blueprints > **New Blueprint Instance**: this repository, branch `production`, Blueprint file `render.production.yaml`.
2. Enter `BASE_URL`. Leave the live-mode variables empty while `MODE=sandbox`.
3. Add the custom domain under the service's Settings, then update `BASE_URL` to match.
4. Point each provider's webhooks at the production address only when switching to live (see `docs/LAUNCH-CHECKLIST.md`).
