import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BuildRefusal, DEFAULT_NODE, NODE_TOOLS, PHP_TOOLS, detectComponent } from './build-detect.mjs';
import { DROP_IN_NAMES, PROTECTED_SLUGS, header, parseList, slugPattern, validRootPath } from './release-package.mjs';

/**
 * The build plan of a website release (build step design §5): every plugin and theme the packager would package under
 * the mapped root path, in its order (plugins, then themes, each by slug bytes), with its detected build; one Node
 * version for the run; Composer on the site's PHP major.minor; a cache key over the planned lock files.
 */
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
function isFile(path) { try { return lstatSync(path).isFile(); } catch { return false; } }

/** A plugin directory with a top-level PHP file carrying `Plugin Name:`, or a theme with a `Theme Name:` style.css. */
function isComponent(type, directory) {
  if (type === 'theme') return isFile(join(directory, 'style.css')) && header(readFileSync(join(directory, 'style.css')), 'Theme Name');
  return readdirSync(directory).some(name => name.endsWith('.php') && isFile(join(directory, name)) && header(readFileSync(join(directory, name)), 'Plugin Name'));
}

export function planBuild({ path = '.', rootPath, scope, excludedComponents = '[]', sitePhp = '' }) {
  if (!validRootPath(rootPath)) throw new Error('invalid root path');
  const types = parseList(scope, 'scope');
  if (types.length === 0 || !types.every(x => x === 'plugins' || x === 'themes')) throw new Error('invalid scope');
  const leftOut = new Set(parseList(excludedComponents, 'excluded components'));
  const root = resolve(path);
  const base = rootPath === '.' ? root : join(root, ...rootPath.split('/'));
  const components = [];
  const notices = [];
  for (const type of ['plugin', 'theme']) {
    const parent = join(base, `${type}s`);
    if (!types.includes(`${type}s`) || !existsSync(parent) || !lstatSync(parent).isDirectory()) continue;
    for (const slug of readdirSync(parent).sort(byBytes)) {
      const directory = join(parent, slug);
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !slugPattern.test(slug) || leftOut.has(`${type}:${slug}`)) continue;
      if (PROTECTED_SLUGS.includes(slug) || (type === 'plugin' && DROP_IN_NAMES.includes(slug)) || !isComponent(type, directory)) continue;
      let found;
      try {
        found = detectComponent(name => isFile(join(directory, name)), name => (isFile(join(directory, name)) ? readFileSync(join(directory, name), 'utf8') : null), slug);
      } catch (error) {
        if (error instanceof BuildRefusal) error.component = { type, slug };
        throw error;
      }
      notices.push(...found.notices);
      if (!found.build) continue;
      const lockHashes = found.locks.map(file => ({ file, sha256: createHash('sha256').update(readFileSync(join(directory, file))).digest('hex') }));
      components.push({ type, slug, directory, tools: found.tools, commands: found.commands, node: found.node, locks: found.locks, lockHashes });
    }
  }
  const wantsNode = components.filter(c => c.tools.some(t => NODE_TOOLS.includes(t)));
  const asked = wantsNode.filter(c => c.node !== null);
  const other = asked.find(c => c.node !== asked[0].node);
  if (other) throw new BuildRefusal('node_conflict', `${asked[0].slug} asks for Node ${asked[0].node} and ${other.slug} for Node ${other.node}. Use one version for both.`);
  // Composer needs the site's PHP; custom commands get it when it is known and run without PHP when it is not.
  const php = /^([0-9]+)\.([0-9]+)/.exec(sitePhp ?? '');
  const composer = components.some(c => c.tools.includes('composer'));
  if (composer && php === null) throw new BuildRefusal('no_php', "The site's PHP version is unknown, so Composer cannot run on GitHub. Open WP Git Deployer on the site, then run the workflow again.");
  const needsPhp = php !== null && components.some(c => c.tools.some(t => PHP_TOOLS.includes(t)));
  const hash = createHash('sha256');
  for (const c of components) for (const lock of c.lockHashes) hash.update(`${c.type}s/${c.slug}/${lock.file}\n${lock.sha256}\n`);
  return {
    builds: components.length > 0,
    needsNode: wantsNode.length > 0,
    nodeVersion: wantsNode.length > 0 ? (asked[0]?.node ?? DEFAULT_NODE) : '',
    needsPhp,
    phpVersion: needsPhp ? `${php[1]}.${php[2]}` : '',
    cacheKey: components.length > 0 ? hash.digest('hex').slice(0, 32) : '',
    components,
    notices,
  };
}
