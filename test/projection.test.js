import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUEST_MARKER } from '../lib/confirmation.js';
import {
  collectSectionsIntoSnapshot,
  createRootTracker,
  deletionPatch,
  instructionSections,
  projectInstructionDiff,
  unifiedDiff,
} from '../lib/projection.js';

// A baseline workspace-instruction message: complete ASGENTS content with an
// `agent-instructions` source carrying `baseline: true` and a set change.
function baselineMessage(content, path, changes) {
  return {
    id: 'baseline-1',
    source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes },
    content: [{ type: 'text', text: `<system-reminder>\nInstructions from: ${path}\n\n${content}\n</system-reminder>` }],
  };
}

// A later change message for the same path (source.baseline is absent).
function changeMessage(content, path, changes) {
  return {
    id: 'change-1',
    source: { kind: 'agent-instructions', form: 'instructions', changes },
    content: [{ type: 'text', text: `\nUpdated instructions from: ${path}\n\nThis file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\n${content}\n` }],
  };
}

function removeMessage(path, changes) {
  return {
    id: 'remove-1',
    source: { kind: 'agent-instructions', form: 'instructions', changes },
    content: [{
      type: 'text',
      text: `<system-reminder>\nInstructions removed: ${path}\n\nThe previously loaded instructions from this file no longer apply.\n</system-reminder>`,
    }],
  };
}

test('当前 DSH Updated instructions 信封也能抽出文件正文并投影为 diff', () => {
  const snapshots = new Map();
  const baseContent = '# AGENTS\n\n旧规则: 直接在根目录工作\n';
  const changedContent = '# AGENTS\n\n新规则: 使用 just new <name> 创建子目录\n';
  const baseline = baselineMessage(baseContent, 'AGENTS.md', [{ action: 'set', scope: '.\0AGENTS.md', path: 'AGENTS.md', digest: 'a' }]);
  projectInstructionDiff(baseline, snapshots);

  const change = {
    id: 'change-dsh-current',
    source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'replace', scope: '.\0AGENTS.md', path: 'AGENTS.md', digest: 'b' }] },
    content: [{
      type: 'text',
      text: `<system-reminder>\nUpdated instructions from: AGENTS.md\n\nThis file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\n${changedContent}</system-reminder>`,
    }],
  };
  const projected = projectInstructionDiff(change, snapshots);
  const diffText = projected.content[0].text;
  assert.equal(diffText.includes('<diff>'), true);
  assert.equal(diffText.includes('<path>AGENTS.md</path>'), true);
  assert.equal(diffText.includes(REQUEST_MARKER), true);
  assert.equal(diffText.includes('Updated instructions from:'), false);
  assert.equal(diffText.includes('+新规则: 使用 just new <name> 创建子目录'), true);
  assert.equal(diffText.includes('+旧规则: 直接在根目录工作'), false);
});

test('baseline 折叠进 snapshot 后, 第一次变化是增量 diff 而不是全量', () => {
  const snapshots = new Map();
  const baseContent = '规则1: 一些基准说明\n规则2: 另外一条说明\n规则3: 第三条说明\n';
  const changedContent = '规则1: 一些基准说明(修改后)\n规则2: 另外一条说明\n规则3: 第三条说明\n';

  const baseline = baselineMessage(baseContent, 'AGENTS.md', [{ action: 'set', scope: '.', path: 'AGENTS.md', digest: 'a' }]);
  const projectedBaseline = projectInstructionDiff(baseline, snapshots);
  // baseline 不上 diff, 原样返回; snapshot 保留文件正文, 包括空白.
  assert.equal(projectedBaseline, baseline);
  assert.equal(projectedBaseline.content[0].text.includes(REQUEST_MARKER), false);
  assert.equal(snapshots.get('AGENTS.md'), instructionSections(baseline.content[0].text)[0].content);

  const change = changeMessage(changedContent, 'AGENTS.md', [{ action: 'replace', scope: '.', path: 'AGENTS.md', digest: 'b' }]);
  const projectedChange = projectInstructionDiff(change, snapshots);
  const diffText = projectedChange.content[0].text;

  // 只改变了一行, diff 中不应出现"规则2/规则3"这类未改动行的完整文本作为新增.
  assert.equal(diffText.includes('<diff>'), true);
  // 变化行出现.
  assert.equal(diffText.includes('规则1: 一些基准说明(修改后)'), true);
  // 未变化的行不应在 diff 中被当作新增的全量文本 (仅作为 context 行出现, 前面带空格).
  assert.equal(diffText.includes('+规则2: 另外一条说明'), false);
  assert.equal(diffText.includes('+规则3: 第三条说明'), false);
  assert.equal(diffText.includes('+规则1: 一些基准说明(修改后)'), true);
  // 快照已更新.
  assert.equal(snapshots.get('AGENTS.md'), instructionSections(change.content[0].text)[0].content);
});

test('没有 baseline 快照时, 旧的空串"前状态"会导致全量 diff (记录旧行为)', () => {
  // 若 baseline 未被折叠, snapshot 里没有该 path, 第一次变化会以空串为前状态.
  const snapshots = new Map();
  const changedContent = '规则1: 一些基准说明(修改后)\n规则2: 另外一条说明\n规则3: 第三条说明\n';

  const change = changeMessage(changedContent, 'AGENTS.md', [{ action: 'replace', scope: '.', path: 'AGENTS.md', digest: 'b' }]);
  const projectedChange = projectInstructionDiff(change, snapshots);
  const diffText = projectedChange.content[0].text;

  // 旧 bug: 前状态为空, 因此全文都被当作新增 (每行前面带 '+').
  assert.equal(diffText.includes('+规则2: 另外一条说明'), true);
  assert.equal(diffText.includes('+规则3: 第三条说明'), true);
});

test('unifiedDiff 相同内容返回空串', () => {
  const x = 'abc\n';
  assert.equal(unifiedDiff(x, x, 'AGENTS.md'), '');
});

test('instructionSections 解析 baseline 的 Instructions from 区块', () => {
  const text = `<system-reminder>\nInstructions from: AGENTS.md\n\n规则1: 一些基准说明\n规则2: 另外一条说明\n</system-reminder>`;
  const sections = instructionSections(text);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].path, 'AGENTS.md');
  assert.equal(sections[0].content, '规则1: 一些基准说明\n规则2: 另外一条说明\n');
});

test('尾部换行不同也会投影为 diff, 而不是放行整文件', () => {
  const snapshots = new Map();
  const baseContent = '# AGENTS\n\n规则\n\n';
  const changedContent = '# AGENTS\n\n规则\n\n\n';
  const baseline = baselineMessage(baseContent, 'AGENTS.md', [{ action: 'set', path: 'AGENTS.md', digest: 'a' }]);
  projectInstructionDiff(baseline, snapshots);

  const change = {
    id: 'change-whitespace',
    source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'replace', path: 'AGENTS.md', digest: 'b' }] },
    content: [{
      type: 'text',
      text: `<system-reminder>\nUpdated instructions from: AGENTS.md\n\nThis file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\n${changedContent}</system-reminder>`,
    }],
  };
  const projected = projectInstructionDiff(change, snapshots);
  const diffText = projected.content[0].text;
  assert.equal(diffText.includes('<diff>'), true);
  assert.equal(diffText.includes('Updated instructions from:'), false);
  assert.equal(diffText.includes('This file changed after it was loaded'), false);
  assert.notEqual(projected, change);
});

test('collectSectionsIntoSnapshot 折叠 set 与 remove', () => {
  const snapshots = new Map();
  const setText = 'Instructions from: AGENTS.md\n\n内容A\n';
  collectSectionsIntoSnapshot(setText, snapshots);
  assert.equal(snapshots.get('AGENTS.md'), '内容A\n');

  const removeText = 'Instructions removed: AGENTS.md\n\n...\n';
  collectSectionsIntoSnapshot(removeText, snapshots);
  assert.equal(snapshots.has('AGENTS.md'), false);
});

test('删除投影成 /dev/null, 不把旧正文整份倒出来, 也不伪装成文件变空', () => {
  const snapshots = new Map();
  const baseContent = '# AGENTS\n\n规则1: 一些基准说明\n规则2: 另外一条说明\n';
  const baseline = baselineMessage(baseContent, 'AGENTS.md', [{ action: 'set', path: 'AGENTS.md', digest: 'a' }]);
  projectInstructionDiff(baseline, snapshots);

  const projected = projectInstructionDiff(
    removeMessage('AGENTS.md', [{ action: 'remove', scope: '.\0AGENTS.md', path: 'AGENTS.md' }]),
    snapshots,
  );
  const diffText = projected.content[0].text;

  assert.equal(diffText.includes('<diff>'), true);
  assert.equal(diffText.includes(deletionPatch('AGENTS.md')), true);
  assert.equal(diffText.includes('+++ /dev/null'), true);
  assert.equal(diffText.includes('+++ b/AGENTS.md'), false);
  assert.equal(diffText.includes('-规则1: 一些基准说明'), false);
  assert.equal(diffText.includes('Instructions removed:'), false);
  assert.equal(diffText.includes('The previously loaded instructions from this file no longer apply.'), false);
  assert.equal(snapshots.has('AGENTS.md'), false);
});

test('没有 snapshot 时删除也不能投影成空 diff', () => {
  const snapshots = new Map();
  const projected = projectInstructionDiff(
    removeMessage('AGENTS.md', [{ action: 'remove', scope: '.\0AGENTS.md', path: 'AGENTS.md' }]),
    snapshots,
  );
  const diffText = projected.content[0].text;

  assert.equal(diffText.includes('<diff></diff>'), false);
  assert.equal(diffText.includes(deletionPatch('AGENTS.md')), true);
  assert.equal(diffText.includes('+++ /dev/null'), true);
});

test('同一批里的更新和删除分别投影', () => {
  const snapshots = new Map();
  projectInstructionDiff(
    baselineMessage('根规则\n', 'AGENTS.md', [{ action: 'set', path: 'AGENTS.md', digest: 'a' }]),
    snapshots,
  );
  snapshots.set('pkg/AGENTS.md', '子规则\n');

  const change = {
    id: 'mixed-1',
    source: {
      kind: 'agent-instructions',
      form: 'instructions',
      changes: [
        { action: 'replace', path: 'AGENTS.md', digest: 'b' },
        { action: 'remove', path: 'pkg/AGENTS.md' },
      ],
    },
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        'Updated instructions from: AGENTS.md',
        '',
        'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.',
        '',
        '新根规则\n',
        'Instructions removed: pkg/AGENTS.md',
        '',
        'The previously loaded instructions from this file no longer apply.',
        '</system-reminder>',
      ].join('\n'),
    }],
  };

  const projected = projectInstructionDiff(change, snapshots);
  const diffText = projected.content[0].text;
  assert.equal(diffText.includes('+新根规则'), true);
  assert.equal(diffText.includes(deletionPatch('pkg/AGENTS.md')), true);
  assert.equal(diffText.includes('<path>AGENTS.md</path>'), true);
  assert.equal(diffText.includes('<path>pkg/AGENTS.md</path>'), true);
  assert.equal(diffText.includes('-子规则'), false);
  assert.equal(snapshots.get('AGENTS.md'), '新根规则\n');
  assert.equal(snapshots.has('pkg/AGENTS.md'), false);
});

// 复现: 从项目 A 的根切到项目 B 的根, 上游 baseline identity 不变,
// 拿 B 的同名路径去探测, 把 "B 没有这个文件" 报成 removed.
function sessionBaseline(relativeRoot, text, changes) {
  return {
    id: 'baseline-root',
    source: {
      kind: 'agent-instructions',
      form: 'instructions',
      baseline: true,
      baselineIdentity: JSON.stringify({ projectRoot: relativeRoot }),
      changes,
    },
    content: [{ type: 'text', text }],
  };
}

const PROJECT_SCOPE = '.\0AGENTS.md';
const GLOBAL_PATH = '~/.dsh/AGENTS.md';
const GLOBAL_SCOPE = 'user-global\0AGENTS.md';

test('跨项目切换 cwd: 同名文件不报删除, 也不和别的项目的文件做 diff', () => {
  const snapshots = new Map();
  const tracker = createRootTracker();
  // 会话从项目 a 开始, 只有用户级 AGENTS.md.
  projectInstructionDiff(
    sessionBaseline('', `<system-reminder>\nInstructions from: ${GLOBAL_PATH}\n\n全局规则\n</system-reminder>`, [
      { action: 'set', scope: GLOBAL_SCOPE, path: GLOBAL_PATH, digest: 'g' },
    ]),
    snapshots, tracker, '/w/a',
  );

  // 切到项目 b: b 的 AGENTS.md 被当作新增.
  const entered = projectInstructionDiff(
    changeMessage('b 的规则\n', 'AGENTS.md', [{ action: 'set', scope: PROJECT_SCOPE, path: 'AGENTS.md', digest: 'b' }]),
    snapshots, tracker, '/w/b',
  ).content[0].text;
  assert.equal(entered.includes('+b 的规则'), true);
  assert.equal(entered.includes('<note>'), false);

  // 切到项目 c, c 也有 AGENTS.md: 上游报 replace, 实际是另一份文件.
  const replaced = projectInstructionDiff(
    changeMessage('c 的规则\n', 'AGENTS.md', [{ action: 'replace', scope: PROJECT_SCOPE, path: 'AGENTS.md', digest: 'c' }]),
    snapshots, tracker, '/w/c',
  ).content[0].text;
  assert.equal(replaced.includes('<note>'), true);
  assert.equal(replaced.includes('+c 的规则'), true);
  assert.equal(replaced.includes('-b 的规则'), false);

  // 切回项目 a, a 没有 AGENTS.md: 上游报 removed, 实际是不再适用.
  const left = projectInstructionDiff(
    removeMessage('AGENTS.md', [{ action: 'remove', scope: PROJECT_SCOPE, path: 'AGENTS.md' }]),
    snapshots, tracker, '/w/a',
  ).content[0].text;
  assert.equal(left.includes(deletionPatch('AGENTS.md')), false);
  assert.equal(left.includes('+++ /dev/null'), false);
  assert.equal(left.includes('<note>'), true);
  assert.equal(left.includes(REQUEST_MARKER), true);
  assert.equal(snapshots.has('AGENTS.md'), false);
});

test('同一项目内真实删除仍是删除, 用户级文件也不受 cwd 影响', () => {
  const snapshots = new Map();
  const tracker = createRootTracker();
  projectInstructionDiff(
    sessionBaseline('', [
      '<system-reminder>',
      `Instructions from: ${GLOBAL_PATH}`,
      '',
      '全局规则\n',
      'Instructions from: AGENTS.md',
      '',
      '项目规则\n</system-reminder>',
    ].join('\n'), [
      { action: 'set', scope: GLOBAL_SCOPE, path: GLOBAL_PATH, digest: 'g' },
      { action: 'set', scope: PROJECT_SCOPE, path: 'AGENTS.md', digest: 'p' },
    ]),
    snapshots, tracker, '/w/a',
  );

  // 用户级文件在别的项目里修改, 仍是同一份文件的增量 diff.
  const globalChange = projectInstructionDiff(
    changeMessage('全局规则\n新规则\n', GLOBAL_PATH, [{ action: 'replace', scope: GLOBAL_SCOPE, path: GLOBAL_PATH, digest: 'g2' }]),
    snapshots, tracker, '/w/b',
  ).content[0].text;
  assert.equal(globalChange.includes('<note>'), false);
  assert.equal(globalChange.includes('+全局规则'), false);

  // 回到项目 a 后删除 a 的 AGENTS.md: root 没变, 照常报删除.
  const removed = projectInstructionDiff(
    removeMessage('AGENTS.md', [{ action: 'remove', scope: PROJECT_SCOPE, path: 'AGENTS.md' }]),
    snapshots, tracker, '/w/a',
  ).content[0].text;
  assert.equal(removed.includes(deletionPatch('AGENTS.md')), true);
  assert.equal(removed.includes('<note>'), false);
});

test('正文没有变化时仍注入 path, 不把路径只藏在空 diff 里', () => {
  const snapshots = new Map();
  const content = '# AGENTS\n\n规则\n';
  const path = '~/.dsh/AGENTS.md';
  snapshots.set(path, content);

  const change = {
    id: 'change-same',
    source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'replace', path, digest: 'b' }] },
    content: [{
      type: 'text',
      text: `<system-reminder>\nUpdated instructions from: ${path}\n\nThis file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\n${content}</system-reminder>`,
    }],
  };
  const projected = projectInstructionDiff(change, snapshots);
  const diffText = projected.content[0].text;
  assert.equal(diffText.includes(`<path>${path}</path>`), true);
  assert.equal(diffText.includes('<diff></diff>'), true);
  assert.equal(diffText.includes(REQUEST_MARKER), true);
  assert.equal(diffText.includes('Updated instructions from:'), false);
});
