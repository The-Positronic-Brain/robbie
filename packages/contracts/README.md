# @robbie-brain/contracts

TypeBox schemas and wire types for the [Robbie](https://github.com/The-Positronic-Brain/robbie)
Brain Server API: the request and response shapes that `brain-api` validates and that every
client (web, desktop, mobile) speaks. The OpenAPI document in the core repository is generated
from these schemas.

```ts
import { Type } from '@sinclair/typebox';
import * as contracts from '@robbie-brain/contracts';
```

Versioned with the server: a breaking change to the API is a major version here.

Licence: AGPL-3.0-or-later.
