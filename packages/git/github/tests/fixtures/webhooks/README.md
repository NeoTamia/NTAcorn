# Recorded webhook payloads

Real GitHub deliveries recorded by [octokit/webhooks](https://github.com/octokit/webhooks)
(`payload-examples/api.github.com`, MIT licence), reduced to the fields around what
`normalizeWebhook` reads and anonymized: accounts are `acme`, `acme-admin` and `acme-org`,
repositories `sample-app` and `worker-app`; avatars, emails, node ids and API URLs are dropped.
Numeric ids, SHAs, refs and timestamps are kept as GitHub sent them.

Each file holds `{ "event": "<X-GitHub-Event>", "payload": { ... } }`.

| File                                      | Recorded delivery                                   |
| ----------------------------------------- | --------------------------------------------------- |
| `push.branch-created.json`                | `push/with-new-branch`                              |
| `push.tag-deleted.json`                   | `push/with-installation` (a deleted tag)            |
| `pull_request.<action>.json`              | `pull_request/<action>`                             |
| `pull_request.opened-fork.json`           | `pull_request/opened` with its head moved to a fork |
| `check_suite.<action>.json`               | `check_suite/<action>`                              |
| `check_run.<action>.json`                 | `check_run/<action>`                                |
| `status.success.json`                     | `status/with-installation`                          |
| `installation.<action>.json`              | `installation/<action>`                             |
| `installation_repositories.<action>.json` | `installation_repositories/<action>`                |
| `ping.json`                               | `ping/with-app_id`                                  |

`pull_request.opened-fork.json` is the only edited delivery: the recorded set has no pull request
from a fork, so its `head.repo`, `user` and `sender` point at an `outsider` fork.
