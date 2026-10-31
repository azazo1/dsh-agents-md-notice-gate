import { isAbsolute, resolve } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import {
  REQUEST_MARKER,
  hasConfirmation
} from './confirmation.js';

// Pure projection helpers for the AGENTS change notice gate. Keeping these
// outside `apply()` makes the diff/snapshot logic unit-testable and keeps the
// plugin's event wiring free of parsing concerns.

export const INSTRUCTION_HEADINGS = /(?:^|\n)(Instructions from:|Additional instructions from:|Updated instructions from:|Instructions removed:) ([^\n]+)\n\n/g;
export const CHANGE_CONFIRMATION_NOTICE = REQUEST_MARKER;

export function blockText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

export function instructionSections(text) {
  if (typeof text !== 'string') return [];
  const sections = [];
  const matches = [...text.matchAll(INSTRUCTION_HEADINGS)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const start = match.index + match[0].length;
    const nextHeading = matches[index + 1]?.index ?? -1;
    const reminderEnd = text.indexOf('</system-reminder>', start);
    const end = nextHeading >= 0 ? nextHeading : reminderEnd >= 0 ? reminderEnd : text.length;
    // Keep the file body verbatim. Trailing spaces and newlines are changes.
    const rawContent = match[1] === 'Instructions removed:' ? '' : text.slice(start, end);
    let content = rawContent;
    if (match[1] === 'Updated instructions from:' || match[1] === 'Additional instructions from:') {
      const separator = rawContent.indexOf('\n\n');
      if (separator >= 0) content = rawContent.slice(separator + 2);
    }
    sections.push({
      path: match[2].trim(),
      action: match[1] === 'Instructions removed:' ? 'remove' : 'set',
      content
    });
  }
  return sections;
}

export function unifiedDiff(previous, current, path) {
  if (previous === current) return '';
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, previous, current, '', '', { context: 3 });
}

/**
 * Compact deletion patch. A reverse-diff against empty content looks like
 * "file now empty" (`+++ b/path`) and dumps the whole previous body; if the
 * snapshot is missing it even collapses to an empty `<diff></diff>`. `/dev/null`
 * is the git convention for "this file is gone".
 * @param path - instruction display path.
 * @returns a header-only deletion patch.
 */
export function deletionPatch(path) {
  return `===================================================================\n--- a/${path}\n+++ /dev/null\n`;
}

// 项目级指令的显示路径相对 project root, 而上游 baseline identity 只记 cwd 到
// project root 的相对路径. 从项目 A 的根切到项目 B 的根时 identity 不变, 上游
// 会拿 A 的 scope 去 B 里探测, 于是 B 没有的文件被报成 "removed". 这里给每份
// 快照记下它所属的 project root 绝对路径, root 变了就按 cwd 切换处理.

/** 每个 session 一份: 最近 baseline 的相对 root, 以及每个项目级路径所属的 root. */
export function createRootTracker() {
  return { relativeRoot: undefined, byPath: new Map() };
}

/**
 * 从 baselineIdentity 取 cwd 到 project root 的相对路径.
 * @param source - agent-instructions 消息的 source.
 * @returns 相对路径, 取不到时为 undefined.
 */
export function baselineRelativeRoot(source) {
  if (typeof source?.baselineIdentity !== 'string') return undefined;
  try {
    const identity = JSON.parse(source.baselineIdentity);
    return typeof identity?.projectRoot === 'string' ? identity.projectRoot : undefined;
  } catch {
    return undefined;
  }
}

/** 当前 project root 的绝对路径; cwd 或相对 root 未知时为 undefined. */
export function currentProjectRoot(tracker, cwd) {
  if (!tracker || tracker.relativeRoot === undefined) return undefined;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
  return resolve(cwd, tracker.relativeRoot);
}

const GLOBAL_SCOPE_DIRECTORIES = new Set(['user-global', 'agents-global']);

/**
 * 用户级指令 (`~/.dsh/AGENTS.md`, `$DSH_HOME/AGENTS.md` 等) 不随 cwd 变化.
 * 优先看 change.scope 的目录部分, 没有 scope 时按显示路径前缀判断.
 */
export function isGlobalInstruction(path, change) {
  if (typeof change?.scope === 'string') {
    const separator = change.scope.indexOf('\0');
    if (separator >= 0) return GLOBAL_SCOPE_DIRECTORIES.has(change.scope.slice(0, separator));
  }
  return path.startsWith('~') || path.startsWith('$');
}

/** 把一组 section 的归属 root 记进 tracker. */
function trackSections(tracker, sections, changesByPath, root) {
  if (!tracker) return;
  for (const section of sections) {
    const change = changesByPath.get(section.path);
    const removed = change?.action === 'remove' || section.action === 'remove';
    if (removed || root === undefined || isGlobalInstruction(section.path, change)) {
      tracker.byPath.delete(section.path);
    } else {
      tracker.byPath.set(section.path, root);
    }
  }
}

/**
 * baseline 消息: 更新相对 root, 并把它带来的文件记到当前 root 下.
 * @param source - baseline 消息的 source.
 * @param sections - baseline 正文解析出的 section.
 * @param tracker - session 的 root tracker, 可省略.
 * @param cwd - 当前工作目录, 可省略.
 */
export function trackBaseline(source, sections, tracker, cwd) {
  if (!tracker) return;
  const relativeRoot = baselineRelativeRoot(source);
  if (relativeRoot !== undefined) tracker.relativeRoot = relativeRoot;
  const changesByPath = new Map((source?.changes ?? []).map((change) => [change?.path, change]));
  trackSections(tracker, sections, changesByPath, currentProjectRoot(tracker, cwd));
}

/** cwd 切换造成的路径重定向说明, 放在 <diff> 外面, 不混进 patch. */
export function rootSwitchNote(path, previousRoot, currentRoot, removed) {
  return removed
    ? `<note>${path} 原指 ${previousRoot} 下的文件. 工作目录切换后 project root 变为 ${currentRoot}, 这里没有同名文件, 所以原文件的指令不再适用. 原文件并没有被删除.</note>`
    : `<note>${path} 原指 ${previousRoot} 下的文件. 工作目录切换后 project root 变为 ${currentRoot}, 现在指向这里的同名文件, 两者是不同的文件, 下面给出新文件全文.</note>`;
}

/**
 * Read the workspace-instruction sections out of one raw message content
 * payload and fold them into a snapshot map (path -> last-rendered content).
 * @param text - raw message content text.
 * @param snapshots - mutable path -> content map.
 * @returns the parsed sections.
 */
export function collectSectionsIntoSnapshot(text, snapshots) {
  const sections = instructionSections(text);
  for (const section of sections) {
    if (section.action === 'remove') snapshots.delete(section.path);
    else snapshots.set(section.path, section.content);
  }
  return sections;
}

/**
 * Rebuild a session's instruction snapshot from the current surface. This is a
 * best-effort recovery path for restore/plugin-reload; the authoritative fold
 * happens when a baseline `agent-instructions` event is observed (see
 * {@link collectSectionsIntoSnapshot}).
 * 恢复出来的项目级快照没有历史 cwd, 一律记到当前 project root 下.
 * @param session - session that owns the surface.
 * @param snapshots - mutable path -> content map to fill.
 * @param tracker - optional root tracker to fill.
 * @param cwd - optional current working directory.
 */
export function rememberSessionInstructions(session, snapshots, tracker, cwd) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return;
  const changesByPath = new Map();
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (event?.type !== 'user/message') continue;
    const source = event.data?.source;
    if (tracker && source?.kind === 'agent-instructions') {
      const relativeRoot = baselineRelativeRoot(source);
      if (relativeRoot !== undefined) tracker.relativeRoot = relativeRoot;
      for (const change of source.changes ?? []) changesByPath.set(change?.path, change);
    }
    for (const section of instructionSections(blockText(event.data?.content))) {
      if (section.action === 'remove') snapshots.delete(section.path);
      else snapshots.set(section.path, section.content);
    }
  }
  if (!tracker) return;
  const root = currentProjectRoot(tracker, cwd);
  trackSections(tracker, [...snapshots.keys()].map((path) => ({ path, action: 'set' })), changesByPath, root);
}

/**
 * Project workspace-instruction changes into a confirmation diff. Returns the
 * message unchanged when it is not an instruction change, and returns the
 * original message for a baseline (which only folds into the snapshot so the
 * first later change is a true delta rather than a full-file diff).
 * @param message - user message to project.
 * @param snapshots - mutable path -> last-rendered content map.
 * @param tracker - optional root tracker; without it cwd switches are not detected.
 * @param cwd - optional current working directory.
 * @returns the (possibly rewritten) message.
 */
export function projectInstructionDiff(message, snapshots, tracker, cwd) {
  if (!message) return message;
  const source = message?.source;
  if (!source || source.kind !== 'agent-instructions' || !Array.isArray(source.changes)) return message;

  const text = blockText(message.content);
  const sections = instructionSections(text);
  if (sections.length === 0) return message;

  const changesByPath = new Map(source.changes.map((change) => [change.path, change]));

  // Baseline event: fold content into the snapshot but never emit a diff — the
  // baseline is the "before" state for every later change.
  if (source.baseline === true) {
    for (const section of sections) {
      if (section.action === 'remove') snapshots.delete(section.path);
      else snapshots.set(section.path, section.content);
    }
    trackBaseline(source, sections, tracker, cwd);
    return message;
  }

  const root = currentProjectRoot(tracker, cwd);
  const patches = [];
  const paths = [];
  const notes = [];
  for (const section of sections) {
    const change = changesByPath.get(section.path);
    const removed = change?.action === 'remove' || section.action === 'remove';
    paths.push(section.path);
    const previousRoot = tracker?.byPath.get(section.path);
    // 同一个显示路径, 记录的 root 和当前 root 不同: 这是 cwd 切换, 不是文件变化.
    const switched = previousRoot !== undefined && root !== undefined && previousRoot !== root
      && !isGlobalInstruction(section.path, change);
    if (switched) notes.push(rootSwitchNote(section.path, previousRoot, root, removed));
    if (removed) {
      if (!switched) patches.push(deletionPatch(section.path));
      snapshots.delete(section.path);
      tracker?.byPath.delete(section.path);
      continue;
    }
    // 跨项目的同名文件没有可比的 "前状态", 按新文件给全文.
    const previous = switched ? '' : snapshots.get(section.path) ?? '';
    const patch = unifiedDiff(previous, section.content, section.path);
    if (patch.length > 0) patches.push(patch);
    snapshots.set(section.path, section.content);
    if (tracker) {
      if (root !== undefined && !isGlobalInstruction(section.path, change)) tracker.byPath.set(section.path, root);
      else tracker.byPath.delete(section.path);
    }
  }

  // Never pass the original full-file update through, even when the patch is
  // empty. That is how whitespace-only re-injections used to leak. Empty diffs
  // still need an explicit path: otherwise the model only sees <diff></diff>.
  const noteText = notes.length > 0 ? `\n${notes.join('\n')}` : '';
  return {
    ...message,
    content: [{
      type: 'text',
      text: `<system-reminder>\n${pathTags(paths)}${noteText}\n<diff>${patches.join('\n\n')}</diff>\n${CHANGE_CONFIRMATION_NOTICE}\n</system-reminder>`
    }]
  };
}

/** Model-facing path tags for one confirmation notice. */
export function pathTags(paths) {
  return paths.map((path) => `<path>${path}</path>`).join('\n');
}

/** Whether an assistant/message after `afterSeq` already carries a valid ACK. */
export function markerAfter(session, afterSeq) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return false;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const seq = nodes[index];
    const event = session.eventAt(seq);
    if (event?.type !== 'assistant/message' || seq <= afterSeq) continue;
    if (hasConfirmation(blockText(event.data?.message?.content))) return true;
  }
  return false;
}

/** Text of the latest assistant/message in the session, or ''. */
export function latestAssistantText(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return '';
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = session.eventAt(nodes[index]);
    if (event?.type === 'assistant/message') return blockText(event.data?.message?.content);
  }
  return '';
}
