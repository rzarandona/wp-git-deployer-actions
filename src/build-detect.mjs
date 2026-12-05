/**
 * Build detection (build step design §4, as amended 5 December 2026): the commands GitHub runs for one plugin or theme
 * before it is packaged. The plugin's BuildDetection implements the same rule for display; both pass
 * contracts/build/detect-vectors.json. A missing or ambiguous lock file is a notice, never a refusal: such a component
 * deploys as committed, as it did before builds existed.
 */
export const DEFAULT_NODE = '24';
export const COMPOSER_INSTALL = 'composer install --no-dev --prefer-dist --no-interaction --no-progress --optimize-autoloader';
/** Tools whose components need Node set up, and those that need PHP (a custom build may use either). */
export const NODE_TOOLS = ['npm', 'yarn', 'pnpm', 'custom'];
export const PHP_TOOLS = ['composer', 'custom'];
const LOCKS = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm' };
const ALL_LOCKS = ['composer.lock', ...Object.keys(LOCKS)];
const COMMANDS = {
  npm: ['npm ci', 'npm run build'],
  pnpm: ['pnpm install --frozen-lockfile', 'pnpm run build'],
  yarn: ['yarn install --frozen-lockfile', 'yarn run build'],
  berry: ['yarn install --immutable', 'yarn run build'],
};
/** Composer requirements that are platform checks, not packages to install. */
const PLATFORM = /^(php(-64bit|-ipv6|-zts|-debug)?|ext-.+|lib-.+|composer(-plugin-api|-runtime-api)?)$/i;
const NODE_VERSION = /^[0-9]{1,2}(\.[0-9]{1,3}){0,2}$/;
const PRINTABLE = /^[\x20-\x7e]{1,500}$/;

export class BuildRefusal extends Error {
  constructor(code, message) { super(message); this.name = 'BuildRefusal'; this.code = code; }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function object(read, name, label) {
  let value;
  try { value = JSON.parse(read(name) ?? ''); } catch { value = undefined; }
  if (!isObject(value)) throw new BuildRefusal('bad_json', `${label}/${name} is not valid JSON.`);
  return value;
}

/** The Node version a component's .nvmrc or .node-version names; null for none, `node` or `lts/*` (the default). */
function fileNode(exists, read, label) {
  for (const file of ['.nvmrc', '.node-version']) {
    if (!exists(file)) continue;
    // The same trim as the plugin's PHP: a leading byte-order mark, then ASCII spaces, tabs and line ends only.
    const text = (read(file) ?? '').replace(/^﻿/, '').replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').replace(/^v/, '');
    if (text === '' || text === 'node' || text === 'lts/*') return null;
    if (!NODE_VERSION.test(text)) throw new BuildRefusal('bad_node', `${label}/${file} must hold a Node version number such as 24.`);
    return text;
  }
  return null;
}

/** `.wp-git-deployer.json`'s `build`: undefined when it says nothing, false for no build, else its commands and Node. */
function override(exists, read, label) {
  if (!exists('.wp-git-deployer.json')) return undefined;
  const doc = object(read, '.wp-git-deployer.json', label);
  if (!Object.hasOwn(doc, 'build')) return undefined;
  const build = doc.build;
  const where = `${label}/.wp-git-deployer.json: `;
  if (build === false) return false;
  if (!isObject(build)) throw new BuildRefusal('bad_override', `${where}build must be false or an object with commands.`);
  if (Object.keys(build).some(key => key !== 'commands' && key !== 'node')) throw new BuildRefusal('bad_override', `${where}build has an unknown key.`);
  const commands = build.commands;
  if (!Array.isArray(commands) || commands.length < 1 || commands.length > 10 || !commands.every(c => typeof c === 'string' && PRINTABLE.test(c))) {
    throw new BuildRefusal('bad_override', `${where}build.commands must be 1 to 10 commands of 1 to 500 printable characters.`);
  }
  if (Object.hasOwn(build, 'node') && !(typeof build.node === 'string' && NODE_VERSION.test(build.node.replace(/^v/, '')))) {
    throw new BuildRefusal('bad_override', `${where}build.node must be a Node version number such as 24.`);
  }
  return { commands, node: Object.hasOwn(build, 'node') ? build.node.replace(/^v/, '') : null };
}

/**
 * One component's build. `exists` and `read` take paths relative to the component directory; `label` names it in
 * sentences (its slug). Composer runs before the JavaScript build.
 */
export function detectComponent(exists, read, label) {
  const custom = override(exists, read, label);
  if (custom === false) return { build: false, tools: [], commands: [], node: null, locks: [], notices: [] };
  if (custom !== undefined) {
    return { build: true, tools: ['custom'], commands: custom.commands, node: custom.node ?? fileNode(exists, read, label),
      locks: ALL_LOCKS.filter(exists), notices: [] };
  }
  const tools = []; const commands = []; const locks = []; const notices = [];
  let node = null;
  if (exists('composer.json')) {
    const composer = object(read, 'composer.json', label);
    if (isObject(composer.require) && Object.keys(composer.require).some(name => !PLATFORM.test(name))) {
      if (exists('vendor/autoload.php')) notices.push(`${label} has vendor/ committed, so Composer does not run on GitHub.`);
      else if (!exists('composer.lock')) notices.push(`${label} has composer.json packages but no composer.lock, so it deploys as committed. Commit composer.lock to install them on GitHub.`);
      else { tools.push('composer'); commands.push(COMPOSER_INSTALL); locks.push('composer.lock'); }
    }
  }
  if (exists('package.json')) {
    const pkg = object(read, 'package.json', label);
    if (isObject(pkg.scripts) && typeof pkg.scripts.build === 'string' && pkg.scripts.build !== '') {
      const present = Object.keys(LOCKS).filter(exists);
      if (present.length === 0) {
        notices.push(`${label} has a build script but no lock file, so it deploys as committed. Commit package-lock.json, yarn.lock or pnpm-lock.yaml to build it on GitHub.`);
      } else if (present.length > 1) {
        notices.push(`${label} has more than one lock file (${present.join(', ')}), so it deploys as committed. Keep the one you use to build it on GitHub.`);
      } else {
        const tool = LOCKS[present[0]];
        const berry = tool === 'yarn' && (exists('.yarnrc.yml') || (typeof pkg.packageManager === 'string' && /^yarn@([2-9]|[1-9][0-9])/.test(pkg.packageManager)));
        tools.push(tool); commands.push(...COMMANDS[berry ? 'berry' : tool]); locks.push(present[0]);
        node = fileNode(exists, read, label);
      }
    }
  }
  return { build: tools.length > 0, tools, commands, node, locks, notices };
}
