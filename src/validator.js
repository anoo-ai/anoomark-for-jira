// Workflow validator: a transition (for example "Approve for print") goes
// through only when every label on the work item is approved in its
// current version.
import { reviewIssue } from './lib/review.js';

export async function run(args) {
  const issueKey = args?.issue?.key;
  if (!issueKey) return { result: true };
  try {
    const r = await reviewIssue(issueKey, { mode: 'app', withSvg: false });
    const open = r.labels.filter((l) => l.status !== 'approved');
    if (!open.length) return { result: true };
    const list = open.map((l) => `${l.name} (${l.status === 'blocked' ? `${l.errors} error(s)` : l.status === 'ready' ? 'waiting for approval' : l.status})`).join(', ');
    return {
      result: false,
      errorMessage: `AnooMark: approve every label in the Label review panel first. Not approved: ${list}.`,
    };
  } catch (e) {
    return { result: false, errorMessage: `AnooMark could not check the labels: ${e.message}` };
  }
}
