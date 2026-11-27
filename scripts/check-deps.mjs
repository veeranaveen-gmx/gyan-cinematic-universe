// Enforces the dependency rules in KICKOFF.md section 3 by reading every workspace package.json.
// pnpm's strict node_modules already blocks imports of undeclared packages, so manifests are the source of truth.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifests = ['apps', 'packages'].flatMap((dir) =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir))
        .map((name) => join(root, dir, name, 'package.json'))
        .filter(existsSync)
        .map((file) => ({ kind: dir, pkg: JSON.parse(readFileSync(file, 'utf8')) }))
    : [],
);
const apps = new Set(manifests.filter((m) => m.kind === 'apps').map((m) => m.pkg.name));
const deps = (pkg) => Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });

const problems = [];
for (const { kind, pkg } of manifests) {
  for (const dep of deps(pkg)) {
    if (apps.has(dep)) problems.push(`${pkg.name} depends on the app ${dep}; apps are never imported`);
  }
  if (pkg.name === '@gcu/shared') {
    const allowedRuntime = new Set(['zod']);
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (!allowedRuntime.has(dep)) problems.push(`@gcu/shared may depend only on zod at runtime, found ${dep}`);
    }
  }
  if (pkg.name === '@gcu/core') {
    const forbidden = ['@gcu/db', '@prisma/client', 'prisma', 'pg', 'pg-boss', 'fastify', '@fastify/static'];
    for (const dep of deps(pkg)) {
      if (forbidden.includes(dep))
        problems.push(`@gcu/core must not touch HTTP or the database directly, found ${dep}`);
    }
  }
  if (kind === 'packages' && deps(pkg).some((d) => apps.has(d))) {
    problems.push(`${pkg.name} is a package and must not depend on an app`);
  }
}

if (problems.length) {
  console.error('Dependency rule violations:\n' + problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}
console.log(`Dependency rules OK (${manifests.length} workspace packages checked)`);
