// Stands in for the node-machine-id package inside the bundles (build.mjs
// points every import of it here).
//
// The credentials files in ~/.orderfood are encrypted with a key derived from
// the machine ID, so a file written on one machine cannot be opened on
// another. When ORDERFOOD_KEY is set (at least 32 characters) it takes the
// machine ID's place: sign in on a Mac, run the server in a container, same
// key on both. Without it, behaviour is unchanged.
import { createHash } from 'node:crypto';
import * as nodeMachineId from 'node-machine-id';

type MachineId = { machineIdSync(original?: boolean): string };

// The package is CommonJS: bundled, its functions are on the namespace;
// loaded by Node, they are on the default export.
const namespace = nodeMachineId as unknown as Partial<MachineId> & { default?: MachineId };
const real: MachineId = typeof namespace.machineIdSync === 'function'
  ? (namespace as MachineId)
  : (namespace.default as MachineId);

function machineIdSync(original?: boolean): string {
  const shared = process.env.ORDERFOOD_KEY;
  if (shared === undefined) return real.machineIdSync(original);
  if (shared.length < 32) {
    throw new Error('ORDERFOOD_KEY must be at least 32 characters');
  }
  return createHash('sha256').update(shared, 'utf8').digest('hex');
}

export default { machineIdSync };
