// PROTOTYPE — build-time <script> stripper for external markdown.
//
// Why: VitePress compiles every .md as a Vue SFC and runs any top-level
// `<script>` / `<script setup>` block in Node during the build. The build runs
// in the deploy workflow with contents/pages/id-token write scopes, so a
// `<script>` block committed to an upstream module's docs/user/*.md is
// arbitrary code execution in that workflow. The sidebar fix closes the
// _sidebar import vector; this closes the markdown vector.
//
// What: walks a directory of copied external content and removes top-level
// `<script>...</script>` blocks from each .md, leaving `<script>` that appears
// inside fenced ``` code blocks (documentation examples) untouched. Logs every
// removal. Intended to run once, right after hack/copy_external_content.sh
// copies the docs.
//
// Usage: node hack/sanitize-external-content.mjs <dir>
//
// Limitations (prototype): line-oriented state machine; does not handle a
// `<script>` opened and closed with other markup interleaved on exotic lines,
// or `<script` written inside an indented (4-space) code block. Good enough to
// evaluate; a production version could parse with a real HTML tokenizer.

import { readFileSync, writeFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';

const FENCE = /^\s*(`{3,}|~{3,})/;
const SCRIPT_OPEN = /<script[\s>]/i;
// Matches a complete inline <script>...</script> span, including permissive
// closing tags accepted by HTML parsers (e.g. `</script >`, `</script foo>`).
const SCRIPT_ONE_LINE = /<script[\s\S]*?<\/script\b[^>]*>/gi;

// Returns { output, removed } where removed is a list of 1-based line numbers
// where a stripped block started.
export function stripScripts(source) {
  const lines = source.split('\n');
  const out = [];
  const removed = [];
  let fenceMarker = null; // the opening ``` / ~~~ run, or null
  let inScript = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (inScript) {
      // Drop lines until the closing tag (inclusive). Match optional whitespace
      // before `>` so `</script >` is also recognized as a valid close.
      if (/<\/script\s*>/i.test(line)) inScript = false;
      continue;
    }

    const fence = line.match(FENCE);
    if (fenceMarker) {
      // Inside a fenced code block: never touch, just watch for the close.
      if (fence && line.trim().startsWith(fenceMarker[0])) fenceMarker = null;
      out.push(line);
      continue;
    }
    if (fence) {
      fenceMarker = fence; // open a fence
      out.push(line);
      continue;
    }

    if (SCRIPT_OPEN.test(line)) {
      if (/<\/script\s*>/i.test(line)) {
        // Opens and closes on one line: strip all complete spans repeatedly
        // until stable to avoid incomplete multi-character sanitization.
        // Then check again. If a <script open still remains after stripping
        // (e.g. unmatched/nested opener), fall through to the multi-line path
        // so the residual opening is not emitted.
        removed.push(i + 1);
        let cleaned = line;
        let next;
        do {
          next = cleaned.replace(SCRIPT_ONE_LINE, '');
          if (next === cleaned) break;
          cleaned = next;
        } while (true);
        if (SCRIPT_OPEN.test(cleaned)) {
          // A <script open survived replacement — treat as multi-line start.
          inScript = true;
        } else if (cleaned.trim()) {
          out.push(cleaned);
        }
        continue;
      }
      // Multi-line block: drop this line and everything until </script>.
      removed.push(i + 1);
      inScript = true;
      continue;
    }

    out.push(line);
  }

  return { output: out.join('\n'), removed };
}

function walkMarkdown(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) walkMarkdown(p, acc);
    else if (st.isFile() && p.endsWith('.md')) acc.push(p);
  }
  return acc;
}

function main() {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node sanitize-external-content.mjs <dir>');
    process.exit(2);
  }
  const root = resolve(dir);
  let files = 0;
  let stripped = 0;
  for (const file of walkMarkdown(root)) {
    files++;
    const src = readFileSync(file, 'utf8');
    const { output, removed } = stripScripts(src);
    if (removed.length) {
      stripped += removed.length;
      writeFileSync(file, output);
      console.warn(
        `[sanitize] ${file.slice(root.length + 1)}: removed <script> block(s) at line(s) ${removed.join(', ')}`,
      );
    }
  }
  console.log(
    `[sanitize] scanned ${files} markdown file(s), removed ${stripped} <script> block(s).`,
  );
}

// Run only when invoked directly, not when imported by a test.
if (import.meta.url === `file://${process.argv[1]}`) main();
