# connectors

**Not implemented — Fase 6** (spec §16.4–§16.5, Epic L).

| Connector         | Purpose                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------- |
| `filesystem/`     | Authorized folders, change detection, hashes before bytes (§17.4)                       |
| `git/`            | Repository operations in authorized repos                                               |
| `home-assistant/` | The physical boundary — Robbie proposes and authorizes, Home Assistant executes (§16.5) |

Every action follows the §16.2 pipeline: propose → classify risk → validate preconditions →
preview → evaluate policy → approve → issue a scoped grant → execute → verify postcondition →
receipt → compensate if needed → record outcome.

Nothing executes without a current grant, and every execution produces a verifiable receipt.
