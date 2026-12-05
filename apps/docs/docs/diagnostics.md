---
title: Diagnostics Reference
description: Redirecting to the ModelScript Linter Rules Reference across all {{metrics.languages}} languages.
head: [["meta", { name: "robots", content: "noindex, follow" }]]
---

# Diagnostics Reference

All ModelScript compiler, static analysis, and formal verification diagnostic rules are documented in the searchable [Linter Rules Reference](/reference/linter-rules).

- **Suppress a rule inline:** Add a comment (`//`, `#`, `--`, `%`, `!`, `;`, or `<!-- -->`) with `modelscript-disable-next-line <rule-or-code>`.
- **Configure severity profiles:** Set `modelscript.diagnostics.lintProfile` (`"default"`, `"relaxed"`, `"strict"`, `"misra"`) or `modelscript.diagnostics.unnecessaryAsHint`.
- **Disable workspace rules:** Add codes or rule slugs to `modelscript.diagnostics.disabledRules`.

<script setup>
import { onMounted } from "vue";
import { useRouter, withBase } from "vitepress";

const router = useRouter();
onMounted(() => {
  const hash = typeof window !== "undefined" ? window.location.hash : "";
  const query = typeof window !== "undefined" ? window.location.search : "";
  router.go(withBase(`/reference/linter-rules${query}${hash}`));
});
</script>
