# @robbie-brain/sdk

TypeScript client for the [Robbie](https://github.com/The-Positronic-Brain/robbie) Brain Server.
Typed with `@robbie-brain/contracts`; the web and desktop apps and the CLI use it.

```ts
import { RobbieClient } from '@robbie-brain/sdk';
```

It is hand-written against the API in `docs/openapi.json` of the core repository, not generated
from it, so a breaking server change is a major version here. Pre-1.0 the surface may still move.

Licence: AGPL-3.0-or-later.
