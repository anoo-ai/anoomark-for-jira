// In-memory stand-in for @forge/api: one Jira project, work items, attachments.
export const db = { externalFetches: [], issues: {}, attachments: {}, comments: [], me: { accountId: 'u-qa', displayName: 'Quinn QA' }, appUser: { accountId: 'app', displayName: 'AnooMark' }, nextId: 1, denied: new Set(), groups: {}, commentsFail: false };
export function route(strings, ...vals) { return strings.reduce((a, s, i) => a + s + (i < vals.length ? encodeURIComponent(vals[i]) : ''), ''); }
const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), headers: { get: () => null } });
function handler(who) {
  return {
    async requestJira(path, opts = {}) {
      const method = opts.method || 'GET';
      let m;
      if ((m = /^\/rest\/api\/3\/issue\/([^/?]+)\?/.exec(path)) && method === 'GET') {
        const i = db.issues[decodeURIComponent(m[1])];
        if (!i) return json(404, 'not found');
        return json(200, { key: i.key, fields: { summary: i.summary, project: { key: i.project }, attachment: i.attachments.map((id) => db.attachments[id].meta) } });
      }
      if ((m = /^\/rest\/api\/3\/attachment\/content\/([^?]+)(\?redirect=false)?$/.exec(path))) {
        // Like Jira: without redirect=false the content endpoint redirects to the media service.
        if (!m[2]) return { ok: false, status: 303, json: async () => ({}), text: async () => '', headers: { get: (h) => (h.toLowerCase() === 'location' ? `https://api.media.atlassian.com/file/${m[1]}` : null) } };
        return json(200, db.attachments[m[1]].content);
      }
      if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/attachments$/.exec(path))) {
        const fm = /filename="([^"]+)"[\s\S]*?\r\n\r\n([\s\S]*)\r\n--/.exec(opts.body);
        return json(200, [addAttachment(decodeURIComponent(m[1]), fm[1], fm[2], who === 'app' ? db.appUser : db.me)]);
      }
      if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(path))) { if (db.commentsFail) return json(403, 'no'); db.comments.push(JSON.parse(opts.body)); return json(201, {}); }
      if (path === '/rest/api/3/myself') return json(200, db.me);
      if ((m = /^\/rest\/api\/3\/mypermissions\?.*permissions=([^&]+)/.exec(path))) {
        const keys = decodeURIComponent(m[1]).split(',');
        return json(200, { permissions: Object.fromEntries(keys.map((key) => [key, { key, havePermission: !db.denied.has(`${db.me.accountId}:${key}`) }])) });
      }
      if ((m = /^\/rest\/api\/3\/user\/groups\?accountId=(.+)$/.exec(path))) {
        return json(200, (db.groups[decodeURIComponent(m[1])] || []).map((name) => ({ name })));
      }
      return json(404, 'unknown ' + path);
    },
  };
}
export function addAttachment(issueKey, filename, content, author) {
  const id = String(db.nextId++);
  db.attachments[id] = { meta: { id, filename, size: content.length, created: new Date(Date.now() + db.nextId * 1000).toISOString(), author }, content };
  db.issues[issueKey].attachments.push(id);
  return db.attachments[id].meta;
}
export const asUser = () => handler('user');
export const asApp = () => handler('app');
export const fetch = async (url) => { db.externalFetches.push(url); return json(404, ''); };
