import { Bundle, Resolve } from './model';
import { Library } from './library';
import { GitHub, Snapshot } from './github';

export async function mergeRemote(library: Library, snapshot: Snapshot, resolve: Resolve, removed: string[] = []): Promise<void> {
  // Fully validated snapshots enter here; a corrupt download cannot partially import.
  for (const bundle of snapshot.bundles) if (!removed.includes(bundle.item.id)) {
    const imported = await library.import(bundle, resolve, true);
    if (!imported) throw new Error('Synchronization cancelled. Resolved imports are retained locally; no upload was performed.');
  }
}
export async function synchronize(options: {
  library: Library; github: GitHub; repository: string; resolve: Resolve;
  approve: (bundles: Bundle[]) => Promise<boolean>; removed?: string[];
}): Promise<{ uploaded: boolean; sha: string }> {
  await options.library.refresh();
  const remote = await options.github.read(options.repository);
  await mergeRemote(options.library, remote, options.resolve, options.removed);
  const bundles = await options.library.refresh();
  if (!await options.approve(bundles)) return { uploaded: false, sha: remote.sha };
  return { uploaded: true, sha: await options.github.push(options.repository, remote, bundles) };
}
