import type { PairedNode } from '@rohal12/spindle/tooling';

/** Every node of a paired tree, depth first in source order (branches' children included). */
export function* walkNodes(nodes: readonly PairedNode[]): Generator<PairedNode> {
  const pending = [nodes.values()];
  while (pending.length > 0) {
    const { value: node, done } = pending.at(-1)!.next();
    if (done) {
      pending.pop();
      continue;
    }
    yield node;
    if (!node.body) continue;
    const { children, branches } = node.body;
    for (let i = branches.length - 1; i >= 0; i--) pending.push(branches[i].children.values());
    pending.push(children.values());
  }
}
