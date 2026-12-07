# @modelscript/api-types

Generated OpenAPI TypeScript contract types shared across ModelScript clients (`apps/web`, `apps/cli`, and API consumers).

---

## Overview

`@modelscript/api-types` provides the type-only contract definitions (`ApiSchemas` and API path/operation interfaces) generated from the ModelScript API OpenAPI specification via `pnpm run generate:api-types` and verified in CI via `pnpm run check:api-types`.

---

## Subpath Exports

| Subpath                               | File             | Description                               |
| :------------------------------------ | :--------------- | :---------------------------------------- |
| `@modelscript/api-types`              | `src/index.d.ts` | Generated OpenAPI TypeScript schema types |
| `@modelscript/api-types/package.json` | `package.json`   | Package manifest metadata                 |

---

## Programmatic Usage

```typescript
import type { ApiSchemas } from "@modelscript/api-types";

type AuthPayload = ApiSchemas["AuthResponse"];
```

---

## Scripts

```bash
pnpm --filter @modelscript/api-types run build      # Typecheck declarations (tsc --noEmit)
pnpm --filter @modelscript/api-types run typecheck  # Typecheck declarations (tsc --noEmit)
pnpm --filter @modelscript/api-types run clean      # Remove tsconfig.tsbuildinfo
```

## License

AGPL-3.0-or-later
