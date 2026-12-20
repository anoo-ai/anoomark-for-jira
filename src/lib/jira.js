// Reading label files attached to Jira work items, and adding sample ones.
import { asApp, asUser, route } from '@forge/api';
import { MAX_CURRENT_LABELS, MAX_DATA_JSON_BYTES, MAX_LABEL_BYTES } from './limits.js';

export { MAX_LABEL_BYTES } from './limits.js';

const LABEL_EXT = /\.(zpl|prn|txt|json)$/i;

/** "formula-case-v2.zpl" and "formula-case (1).zpl" are versions of "formula-case". */
export function labelName(filename) {
  return filename
    .replace(/\.data\.json$/i, '')
    .replace(/\.(zpl|prn|txt|json)$/i, '')
    .replace(/\s*\(\d+\)$/, '')
    .replace(/[-_ ]v\d+$/i, '')
    .trim();
}

function as(mode) {
  return mode === 'app' ? asApp() : asUser();
}

export async function getIssue(issueKey, mode = 'user') {
  const res = await as(mode).requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=attachment,project,summary,reporter,status`
  );
  if (!res.ok) throw new Error(`Cannot read ${issueKey} (${res.status}). Check that it exists and you can see it.`);
  return res.json();
}

// redirect=false makes Jira return the file itself instead of a redirect to the
// media service, so the app never fetches from outside the Jira API (no egress).
async function download(att, mode) {
  const res = await as(mode).requestJira(route`/rest/api/3/attachment/content/${att.id}?redirect=false`);
  if (res.ok) return res.text();
  throw new Error(`Cannot download ${att.filename} (${res.status})`);
}

/**
 * The newest file of each label on a work item, with its content.
 * A template (.json) uses the newest matching .data.json for its field values.
 */
export async function labelFiles(issue, mode = 'user') {
  const atts = (issue.fields.attachment || [])
    .filter((a) => LABEL_EXT.test(a.filename))
    .sort((a, b) => new Date(b.created) - new Date(a.created));
  const byName = new Map();
  const dataFor = new Map();
  for (const a of atts) {
    const name = labelName(a.filename);
    if (/\.data\.json$/i.test(a.filename)) {
      if (!dataFor.has(name)) dataFor.set(name, a);
      continue;
    }
    if (!byName.has(name)) byName.set(name, { latest: a, older: 0 });
    else byName.get(name).older += 1;
  }
  const out = [];
  const labels = [...byName.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [index, [name, { latest, older }]] of labels.entries()) {
    const base = {
      name,
      filename: latest.filename,
      attachmentId: latest.id,
      created: latest.created,
      author: latest.author ? { accountId: latest.author.accountId, displayName: latest.author.displayName, accountType: latest.author.accountType || null } : null,
      olderVersions: older,
      kind: /\.json$/i.test(latest.filename) ? 'template' : 'zpl',
    };
    if (index >= MAX_CURRENT_LABELS) {
      // Keep excess current labels visible: silently dropping one could let an
      // older approval unlock the workflow.
      out.push({ ...base, error: `This work item has more than ${MAX_CURRENT_LABELS} current labels. Move this label to another work item before review.` });
      continue;
    }
    if (latest.size > MAX_LABEL_BYTES) {
      // Never drop the newest version: an older approved one would pass instead.
      out.push({
        ...base,
        error: `${latest.filename} is ${Math.round(latest.size / 1024)} KB. AnooMark reads label files up to ${MAX_LABEL_BYTES / 1024} KB, so it cannot be checked or approved.`,
      });
      continue;
    }
    const data = base.kind === 'template' ? dataFor.get(name) : null;
    if (data && data.size > MAX_DATA_JSON_BYTES) {
      // Check Jira metadata first: do not spend a download on data we reject.
      out.push({
        ...base,
        error: `${data.filename} is ${Math.round(data.size / 1024)} KB. AnooMark reads data JSON up to ${MAX_DATA_JSON_BYTES / 1024} KB, so this label cannot be checked or approved.`,
      });
      continue;
    }
    const content = await download(latest, mode);
    const file = { ...base, content };
    if (data) {
      file.data = await download(data, mode);
      file.dataFile = data.filename;
    }
    out.push(file);
  }
  return out;
}

/** Attach a text file to a work item, as the app. */
export async function attach(issueKey, filename, text) {
  const boundary = `----anoomark${Date.now().toString(16)}`;
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    'Content-Type: text/plain\r\n\r\n' +
    `${text}\r\n--${boundary}--\r\n`;
  const res = await asApp().requestJira(route`/rest/api/3/issue/${issueKey}/attachments`, {
    method: 'POST',
    headers: {
      'X-Atlassian-Token': 'no-check',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      Accept: 'application/json',
    },
    body,
  });
  if (!res.ok) throw new Error(`Could not attach ${filename} (${res.status}): ${await res.text()}`);
  return res.json();
}

/** Add a comment in Atlassian Document Format. */
export async function comment(issueKey, paragraphs) {
  const body = {
    type: 'doc',
    version: 1,
    content: paragraphs.map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })),
  };
  try {
    const res = await asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ body }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Which of these Jira permissions the current user has on a work item. */
export async function myPermissions({ issueKey, projectKey }, keys) {
  const res = issueKey
    ? await asUser().requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${keys.join(',')}`)
    : await asUser().requestJira(route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${keys.join(',')}`);
  if (!res.ok) throw new Error(`Could not check your Jira permissions (${res.status}).`);
  const p = (await res.json()).permissions || {};
  return new Set(keys.filter((key) => p[key] && p[key].havePermission));
}

/** Names of the Jira groups a user belongs to. */
export async function groupsOf(accountId) {
  const res = await asApp().requestJira(route`/rest/api/3/user/groups?accountId=${accountId}`);
  if (!res.ok) throw new Error(`Could not read the approver's groups (${res.status}).`);
  return (await res.json()).map((g) => g.name);
}

export async function me() {
  const res = await asUser().requestJira(route`/rest/api/3/myself`);
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  if (!u || !u.accountId) return null;
  return { accountId: u.accountId, displayName: u.displayName || u.accountId };
}
