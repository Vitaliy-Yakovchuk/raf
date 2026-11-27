import { readFileSync } from 'node:fs';
import { findInventoryConflict, profileFiles } from '../src/test-run-integration-profiles.ts';

type InventoryProfile = Parameters<typeof profileFiles>[0];
const { project, additions }: {
  project: { profiles: Record<string, InventoryProfile> };
  additions: { profiles?: Record<string, InventoryProfile> };
} = JSON.parse(readFileSync(0, 'utf8'));
const membership = new Map<string, string>();
for (const [profileId, profile] of Object.entries(project.profiles ?? {})) {
  for (const file of profileFiles(profile)) membership.set(file, profileId);
}
for (const [profileId, addition] of Object.entries(additions.profiles ?? {})) {
  const otherOwners = new Map([...membership].filter(([, ownerId]) => ownerId !== profileId));
  const testKind = addition.testKind ?? project.profiles?.[profileId]?.testKind;
  const addedFiles = profileFiles({ ...addition, testKind });
  const conflict = findInventoryConflict(addedFiles, otherOwners);
  if (conflict) {
    process.stderr.write(`File ${conflict.file}: duplicate inventory membership in profile ${profileId}; owner profileId: ${conflict.profileId}\n`);
    process.exit(1);
  }
  for (const file of addedFiles) membership.set(file, profileId);
}
