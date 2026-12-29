// These are views of the visible message records. No LLM, scoring, or
// substring heuristics decide which user turns or current-window replies survive.
import { formatLocalTimestamp, sliceUtf16Safe } from './paths.mjs';
import { mediaLines } from './transcript.mjs';

const caption = (r) => {
  const ts = formatLocalTimestamp(r.createdAt);
  return '`#' + r.ref + '`' + (ts ? ' · ' + ts : '');
};

function heading(r, label) {
  const version = r.stable ? ' ref=' + r.stable : '（未能固定版本，按窗口和步号核对）';
  const note = r.revokedReason ? ' 【有后续变更，请核对范围】 ' + r.revokedReason : '';
  return '### ' + label + '（' + caption(r) + '）' + version + note;
}

function visibleBlock(r) {
  const user = r.kind === 'user';
  const label = user ? '👤 用户' : r.isRelayFarewell ? '🤖 交接时的发言'
    : r.isFinalReply ? '🤖 助手回复' : '🤖 助手进度';
  const body = r.body ?? r.text;
  const out = [heading(r, label)];
  if (user && !body.trim()) out.push('> 此步用户正文为空，请核对所附资料。');
  out.push(...mediaLines(r.media, '#' + r.ref));
  // Never normalize the body here. Page boundaries may split it, but joining
  // the files in the order advertised on the seed returns the original bytes.
  out.push(body);
  return out.join('\n');
}

function chronologyBlock(turn) {
  const ts = formatLocalTimestamp(turn.createdAt);
  const location = '#' + turn.ref + (ts ? ' ' + ts : '');
  const ref = turn.stable ? ' ref=' + turn.stable : '（未固定版本）';
  const lines = [location + ref];
  if (turn.revokedReason) lines.push('有后续变更，请核对范围。' + turn.revokedReason);
  if (!turn.text) lines.push('> 此步正文为空。');
  lines.push(...mediaLines(turn.media, '#' + turn.ref), turn.body ?? turn.text);
  return lines.join('\n');
}

export function userChronology({ allTurns, sourceIssues }) {
  const intro = [
    '# 本任务接力链的用户原话（共 ' + allTurns.length + ' 条，按发言顺序）',
    '> 以下为历史记录。按当时讨论的对象、后续改口和当前请求判断适用范围。旧的提议和许可不自动延续到其他任务。',
    '> 附件行标明所属消息。正文为空的上传仍单列一步。引用可用 history read 回查。',
    ...sourceIssues.map(s => '> ' + s),
  ].join('\n');
  return [intro, ...allTurns.map(chronologyBlock)].join('\n\n');
}

// Include the complete outgoing window and carry the conversation across
// windows that contained only work. Select by record identity, never by text.
export function dialogueRecords({ chain, visible, allTurns }, recentTurns) {
  const lastWindow = chain.at(-1)?.window;
  const count = Number.isSafeInteger(recentTurns) && recentTurns > 0 ? recentTurns : 5;
  const keep = new Set(visible.filter(r => r.window === lastWindow));
  const recent = allTurns.slice(-count);
  for (const t of recent) {
    keep.add(t);
    const answer = t.replies.findLast(r => r.isFinalReply && !r.isRelayFarewell);
    const progress = t.replies.findLast(r => !r.isRelayFarewell);
    const send = t.replies.findLast(r => r.isRelayFarewell);
    if (answer) keep.add(answer);
    if (progress) keep.add(progress);
    if (send) keep.add(send);
  }
  // A receiver can start mid-answer, or with the user's selection of an
  // option from an earlier window. Keep complete preceding replies as well
  // as the question that elicited them. No content from sibling forks.
  const firstInWindow = visible.find(r => r.window === lastWindow);
  const latest = allTurns.at(-1);
  const anchors = new Set([firstInWindow, recent[0], latest].filter(Boolean));
  let previousUser, previousAnswer, previousMessage;
  for (const r of visible) {
    if (anchors.has(r)) {
      for (const item of [previousUser, previousAnswer, previousMessage]) {
        if (item) keep.add(item);
      }
    }
    if (r.kind === 'user') previousUser = r;
    else if (r.isFinalReply && !r.isRelayFarewell) previousAnswer = r;
    if (!r.isRelayFarewell) previousMessage = r;
  }
  return visible.filter(r => keep.has(r));
}

export function renderDialogue(artifacts, recentTurns) {
  const rows = dialogueRecords(artifacts, recentTurns);
  const win = artifacts.chain.at(-1)?.window ?? 1;
  const lead = [
    '## 上一窗 W' + win + ' 的可见对话和此前相关问答（旧 → 新）',
    '> 上一窗包含用户、助手回复及进度。旧窗仅列衔接所需的记录，完整用户时间线另见用户原话文件。',
    '> 每段以窗口号和步号标明出处。助手提出的选项不代表用户已经同意。文件、命令和工具结果请按原始记录核对。',
  ].join('\n');
  if (!rows.length) return lead + '\n\n本次没有可展示的对话。请核对来源提示和前任笔记。';
  return [lead, ...rows.map(visibleBlock)].join('\n\n');
}

// The seed is a navigation card. Its preview never replaces the uncut body.
export function requestPreview(turn) {
  const raw = turn.body ?? turn.text;
  if (!raw.trim()) return turn.media?.length
    ? '此消息只有附件。请按该步号读取用户原话文件里的附件位置。'
    : '此消息正文为空。请先核对相邻对话。';
  const prefix = sliceUtf16Safe(raw, 0, 1600).split('\n').slice(0, 45).join('\n');
  return raw.length === prefix.length ? raw
    : prefix + '\n\n> 这里只显示开头，请读用户原话文件中 #' + turn.ref + ' 的全文及所列续页。';
}
