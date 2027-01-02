/**
 * roo-extensions #5342 — keeps the part of a task tree that holds in an answer.
 *
 * Tasks are taken whole, in this order: the way from the root to the requested task,
 * then its descendants level by level, then the rest of the family level by level. Each
 * task comes after its parent, so any first part of the order is itself a tree.
 */

import type { TaskTreeNode } from './format-ascii-tree.js';

/** Every task of the tree, the ones to keep first at the head. */
export function treePriorityOrder(root: TaskTreeNode, targetId: string): TaskTreeNode[] {
    const order: TaskTreeNode[] = [];
    const taken = new Set<TaskTreeNode>();
    const take = (node: TaskTreeNode): void => {
        if (!taken.has(node)) {
            taken.add(node);
            order.push(node);
        }
    };
    const takeByLevel = (start: TaskTreeNode): void => {
        let level = [start];
        while (level.length > 0) {
            level.forEach(take);
            level = level.flatMap(node => node.children ?? []);
        }
    };

    const path = pathTo(root, targetId);
    path.forEach(take);
    if (path.length > 0) takeByLevel(path[path.length - 1]);
    takeByLevel(root);
    return order;
}

/** From the root to the requested task, both included; empty when it is not in the tree. */
function pathTo(root: TaskTreeNode, targetId: string): TaskTreeNode[] {
    if (root.taskId === targetId) return [root];
    for (const child of root.children ?? []) {
        const rest = pathTo(child, targetId);
        if (rest.length > 0) return [root, ...rest];
    }
    return [];
}

/** A copy of the tree limited to `kept`; a task that lost children says how many. */
export function restrictTree(root: TaskTreeNode, kept: ReadonlySet<TaskTreeNode>): TaskTreeNode {
    const { children, ...own } = root;
    if (!children) return { ...own };
    const keptChildren = children.filter(child => kept.has(child));
    const omitted = children.length - keptChildren.length;
    return {
        ...own,
        ...(omitted > 0 ? { childrenOmitted: omitted } : {}),
        ...(keptChildren.length > 0 ? { children: keptChildren.map(child => restrictTree(child, kept)) } : {}),
    };
}
