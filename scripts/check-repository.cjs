const { execFileSync } = require('node:child_process');

function trackedFiles(options = []) {
  return execFileSync('git', ['ls-files', '-z', ...options], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

const markdown = trackedFiles().filter(file => /\.(md|markdown)$/i.test(file));
const localOnly = trackedFiles(['--cached', '--ignored', '--exclude-standard']);

if (markdown.length !== 1 || markdown[0] !== 'README.md') {
  console.error('Track README.md at the project root as the single Markdown guide.');
  process.exitCode = 1;
}

if (localOnly.length) {
  console.error('Local-only files in the Git index:\n' + localOnly.join('\n'));
  process.exitCode = 1;
}
