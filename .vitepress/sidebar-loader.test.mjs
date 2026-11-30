import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname, basename } from 'path';
import { createSidebarLoader } from './sidebar-loader.mjs';

// Each test gets its own temp root standing in for docs/external-content.
// writeModuleUser writes a file into <root>/<repo>/docs/user.
function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'sidebar-test-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function userDir(root, repo = 'mod') {
  const dir = resolve(root, `${repo}/docs/user`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(dir, name, contents) {
  const p = join(dir, name);
  writeFileSync(p, contents);
  return p;
}

test('parses an inert _sidebar.json', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(dir, '_sidebar.json', JSON.stringify([{ text: 'A', link: './a' }]));
    const { readSidebar } = createSidebarLoader({ root });
    assert.deepEqual(readSidebar('mod'), [{ text: 'A', link: './a' }]);
  });
});

test('parses a legacy default export of literals without executing it', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(
      dir,
      '_sidebar.ts',
      `export default [{ text: 'A' as const, link: \`./a\` }] satisfies unknown[];`,
    );
    const { readSidebar, legacySidebars } = createSidebarLoader({ root });
    assert.deepEqual(readSidebar('mod'), [{ text: 'A', link: './a' }]);
    assert.deepEqual(legacySidebars, ['mod']);
  });
});

test('resolves a local const referenced by the default export (#4)', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(
      dir,
      '_sidebar.ts',
      `const sidebar = [{ text: 'A' }];\nexport default sidebar;`,
    );
    const { readSidebar } = createSidebarLoader({ root });
    assert.deepEqual(readSidebar('mod'), [{ text: 'A' }]);
  });
});

test('resolves a nested relative import (#4 .js -> .ts)', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(dir, 'child.ts', `export const items = [{ text: 'Child' }];`);
    // specifier ends in .js but the real file is child.ts
    write(
      dir,
      '_sidebar.ts',
      `import { items } from './child.js';\nexport default [{ text: 'P', items }];`,
    );
    const { readSidebar } = createSidebarLoader({ root });
    assert.deepEqual(readSidebar('mod'), [
      { text: 'P', items: [{ text: 'Child' }] },
    ]);
  });
});

test('resolves a folder import via index (#4)', () => {
  withRoot((root) => {
    const dir = userDir(root);
    mkdirSync(join(dir, 'sub'));
    write(join(dir, 'sub'), 'index.ts', `export default [{ text: 'Idx' }];`);
    write(dir, '_sidebar.ts', `import s from './sub';\nexport default s;`);
    const { readSidebar } = createSidebarLoader({ root });
    assert.deepEqual(readSidebar('mod'), [{ text: 'Idx' }]);
  });
});

test('resolves a re-export from another module (#3)', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(dir, 'b.ts', `export const foo = [{ text: 'FromB' }];`);
    write(dir, '_sidebar.ts', `export { foo as default } from './b';`);
    const { readSidebar } = createSidebarLoader({ root });
    assert.deepEqual(readSidebar('mod'), [{ text: 'FromB' }]);
  });
});

test('rejects an import that escapes the root via a relative path', () => {
  withRoot((root) => {
    const dir = userDir(root);
    // A real file placed one level ABOVE the root, i.e. outside it.
    const evil = join(dirname(root), `evil-${basename(root)}.ts`);
    writeFileSync(evil, `export default [{ text: 'Evil' }];`);
    try {
      // Climb from <root>/mod/docs/user up past <root> to its parent.
      write(dir, '_sidebar.ts', `import x from '../../../../evil-${basename(root)}';\nexport default x;`);
      const { readSidebar } = createSidebarLoader({ root, failOnError: true });
      assert.throws(() => readSidebar('mod'), /escapes external-content root/);
    } finally {
      rmSync(evil, { force: true });
    }
  });
});

test('rejects a symlinked sidebar that points outside the root', () => {
  withRoot((root) => {
    const dir = userDir(root);
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    const target = write(outside, 'real.json', JSON.stringify([{ text: 'X' }]));
    symlinkSync(target, join(dir, '_sidebar.json'));
    const { readSidebar } = createSidebarLoader({ root, failOnError: true });
    assert.throws(() => readSidebar('mod'), /escapes external-content root/);
    rmSync(outside, { recursive: true, force: true });
  });
});

test('does not read a non-regular file (no hang on a FIFO/device-like path)', () => {
  withRoot((root) => {
    const dir = userDir(root);
    // A directory named _sidebar.json is not a regular file -> treated as absent.
    mkdirSync(join(dir, '_sidebar.json'));
    const { readSidebar } = createSidebarLoader({ root });
    // Falls through to "none found" -> empty (non-CI).
    assert.deepEqual(readSidebar('mod'), []);
  });
});

test('enforces the import-depth limit', () => {
  withRoot((root) => {
    const dir = userDir(root);
    // a -> b -> c -> d -> e -> f -> g : deeper than MAX_IMPORT_DEPTH (5)
    for (const [name, next] of [
      ['_sidebar.ts', 'b'],
      ['b.ts', 'c'],
      ['c.ts', 'd'],
      ['d.ts', 'e'],
      ['e.ts', 'f'],
      ['f.ts', 'g'],
    ]) {
      write(dir, name, `import x from './${next}';\nexport default x;`);
    }
    write(dir, 'g.ts', `export default [{ text: 'deep' }];`);
    const { readSidebar } = createSidebarLoader({ root, failOnError: true });
    assert.throws(() => readSidebar('mod'), /nesting too deep/);
  });
});

test('rejects executable constructs (function call) instead of running them', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(
      dir,
      '_sidebar.ts',
      `export default require('child_process').execSync('id');`,
    );
    const { readSidebar } = createSidebarLoader({ root, failOnError: true });
    assert.throws(() => readSidebar('mod'), /non-literal expression/);
  });
});

test('failOnError=false degrades to an empty sidebar; true throws (#5)', () => {
  withRoot((root) => {
    const dir = userDir(root);
    write(dir, '_sidebar.json', '{ not valid json');
    assert.deepEqual(
      createSidebarLoader({ root, failOnError: false }).readSidebar('mod'),
      [],
    );
    assert.throws(
      () => createSidebarLoader({ root, failOnError: true }).readSidebar('mod'),
      /_sidebar\.json is present but invalid/,
    );
  });
});

test('missing sidebar: empty locally, fatal in CI (#5)', () => {
  withRoot((root) => {
    userDir(root); // dir exists, no sidebar file
    assert.deepEqual(
      createSidebarLoader({ root, failOnError: false }).readSidebar('mod'),
      [],
    );
    assert.throws(
      () => createSidebarLoader({ root, failOnError: true }).readSidebar('mod'),
      /no _sidebar\.json or _sidebar/,
    );
  });
});
