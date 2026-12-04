// SPDX-License-Identifier: AGPL-3.0-or-later

import { parse as parseYaml } from "yaml";

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Lightweight markdown-it block rule for:
 *   ::: modelscript-artifact
 *   title: "..."
 *   artifactId: "42"
 *   ...
 *   ```modelica
 *   ...
 *   ```
 *   :::
 */
export function modelscriptArtifactMarkdownPlugin(md: {
  block: {
    ruler: {
      before: (
        beforeName: string,
        ruleName: string,
        fn: (state: any, startLine: number, endLine: number, silent: boolean) => boolean,
      ) => void;
    };
  };
}): void {
  md.block.ruler.before("fence", "modelscript_artifact", (state, startLine, endLine, silent) => {
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const startMax = state.eMarks[startLine];
    const openLine = state.src.slice(startPos, startMax).trim();

    if (!/^:::\s*modelscript-artifact\b/.test(openLine)) {
      return false;
    }
    if (silent) return true;

    let nextLine = startLine + 1;
    let foundClose = false;
    let inCodeFence = false;

    while (nextLine < endLine) {
      const pos = state.bMarks[nextLine] + state.tShift[nextLine];
      const max = state.eMarks[nextLine];
      const lineText = state.src.slice(pos, max).trim();

      if (lineText.startsWith("```")) {
        inCodeFence = !inCodeFence;
      } else if (!inCodeFence && lineText === ":::") {
        foundClose = true;
        break;
      }
      nextLine++;
    }

    if (!foundClose) return false;

    const rawLines: string[] = [];
    for (let i = startLine + 1; i < nextLine; i++) {
      rawLines.push(state.src.slice(state.bMarks[i], state.eMarks[i]));
    }
    const blockBody = rawLines.join("\n");

    let extractedCode = "";
    let extractedLang = "";
    const metaPart = blockBody.replace(
      /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/m,
      (_full, lang: string, code: string) => {
        extractedLang = (lang || "").trim();
        extractedCode = code.replace(/\n$/, "");
        return "";
      },
    );

    let props: Record<string, unknown> = {};
    try {
      const parsed = parseYaml(metaPart.trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        props = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to empty props if YAML is malformed
    }

    if (extractedCode && !props.code) {
      props.code = extractedCode;
    }
    if (extractedLang && !props.dialect) {
      props.dialect = extractedLang;
    }

    const attrPairs: string[] = [];
    const allowedStringProps = [
      "artifactId",
      "title",
      "dialect",
      "view",
      "kind",
      "height",
      "aspectRatio",
      "poster",
      "caption",
      "figure",
      "hint",
      "anchor",
      "token",
      "activate",
      "code",
    ];

    for (const key of allowedStringProps) {
      const val = props[key];
      if (val !== undefined && val !== null && String(val).length > 0) {
        attrPairs.push(`${key}="${escapeHtmlAttr(String(val))}"`);
      }
    }
    if (props.isMultiFile === true) {
      attrPairs.push(`:isMultiFile="true"`);
    }

    const token = state.push("html_block", "", 0);
    token.map = [startLine, nextLine + 1];
    token.content = `<ModelScriptArtifact ${attrPairs.join(" ")} />\n`;

    state.line = nextLine + 1;
    return true;
  });
}
