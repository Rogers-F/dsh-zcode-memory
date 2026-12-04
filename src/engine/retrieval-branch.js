/**
 * SPDX-License-Identifier: Apache-2.0
 * Derived from ZCode apps/zcode-cli/packages/core/src/memory/project-memory-retrieval-branch.ts (v4.0.0).
 * Modifications: none in behavior; the file exists so the branch decision has one owner.
 */

/** 项目记忆的检索分支：索引注入（默认）或语义召回。 */
export const PROJECT_MEMORY_RETRIEVAL_BRANCHES = Object.freeze(['default-index', 'semantic-recall']);

// 当前默认检索分支关闭 Semantic Recall；未来切换只修改这一处值。
const PROJECT_MEMORY_SEMANTIC_RECALL_ENABLED = false;

export const ENABLE_PROJECT_MEMORY_SEMANTIC_RECALL = PROJECT_MEMORY_SEMANTIC_RECALL_ENABLED;

export function resolveProjectMemoryRetrievalBranch(semanticRecallEnabled = PROJECT_MEMORY_SEMANTIC_RECALL_ENABLED) {
  return semanticRecallEnabled ? 'semantic-recall' : 'default-index';
}

export const ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH = resolveProjectMemoryRetrievalBranch(PROJECT_MEMORY_SEMANTIC_RECALL_ENABLED);
