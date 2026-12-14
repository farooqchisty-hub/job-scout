// End-to-end check of a locally running agent.
//   node scripts/smoke-test.mjs http://localhost:9471 [mock]
// Pass "mock" as the second argument when scripts/mock-services.mjs is running
// and the agent was started with TELEGRAM_API_BASE pointing at it.
// It uses a made-up resume (scripts/sample-resume.txt). It never talks to the real Telegram.

import fs from 'node:fs';

const BASE = process.argv[2] || 'http://localhost:8787';
const MOCK = process.argv[3] === 'mock';
const resume = fs.readFileSync(new URL('./sample-resume.txt', import.meta.url), 'utf8');
let cookie = '';
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); };

async function call(path, { method = 'GET', body, headers = {}, auth = true, raw = false } = {}) {
  const h = { ...headers };
  if (auth && cookie) h.cookie = cookie;
  if (body !== undefined && !raw) { h['content-type'] = 'application/json'; h.origin = h.origin || BASE; }
  const res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : raw ? body : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, text, data, headers: res.headers };
}

// ---- first visit: claim ----
let r = await call('/');
const fresh = /Claim your agent/.test(r.text);
if (fresh) {
  ok('first visit shows the claim page', true);
  r = await call('/api/state'); ok('API is closed before claim', r.status === 401);
  r = await call('/api/claim', { method: 'POST', body: { passphrase: 'short' } }); ok('short passphrase refused', r.status === 400);
  r = await call('/api/claim', { method: 'POST', body: { passphrase: 'correct horse battery' }, headers: { origin: 'https://evil.example' } }); ok('claim from another website refused', r.status === 403);
  r = await call('/api/claim', { method: 'POST', body: { passphrase: 'correct horse battery' } });
  ok('claim works', r.status === 200 && /scout_session=/.test(r.headers.get('set-cookie') || ''));
  ok('session cookie is HttpOnly and SameSite', /HttpOnly/.test(r.headers.get('set-cookie')) && /SameSite=Lax/.test(r.headers.get('set-cookie')));
} else {
  console.log('(agent already claimed, logging in)');
}
r = await call('/api/claim', { method: 'POST', body: { passphrase: 'another one 123' }, auth: false }); ok('second claim refused', r.status === 409);

// ---- login ----
r = await call('/', { auth: false }); ok('owner page redirects to login without a session', r.status === 302 && /\/login$/.test(r.headers.get('location') || ''));
r = await call('/api/state', { auth: false }); ok('owner API refuses without a session', r.status === 401);
r = await call('/api/login', { method: 'POST', body: { passphrase: 'wrong wrong wrong' }, auth: false }); ok('wrong passphrase refused', r.status === 401);
r = await call('/api/login', { method: 'POST', body: { passphrase: 'correct horse battery' }, auth: false });
ok('login works', r.status === 200);
cookie = (r.headers.get('set-cookie') || '').split(';')[0];
r = await call('/api/state'); ok('state readable after login', r.status === 200 && r.data && 'ranked' in r.data);
ok('state never contains the passphrase hash or a token', !/hash|salt|headerSecret|pathSecret/.test(r.text));
r = await call('/api/setup', { method: 'POST', body: { resume }, headers: { origin: 'https://evil.example' } }); ok('cross-site POST refused', r.status === 403);

// ---- pages ----
for (const p of ['/', '/setup', '/how', '/login']) { r = await call(p); ok(`page ${p} loads`, r.status === 200 || (p === '/login' && r.status === 302), `${r.status}`); }
r = await call('/'); ok('pages carry a script nonce policy', /script-src 'nonce-/.test(r.headers.get('content-security-policy') || ''));
r = await call('/nope'); ok('unknown page is a 404', r.status === 404);
r = await call('/draft/999999'); ok('unknown draft is a 404', r.status === 404);

// ---- base: setup and a run ----
r = await call('/api/setup', { method: 'POST', body: { resume: 'too short' } }); ok('tiny resume refused', r.status === 400);
r = await call('/api/setup', { method: 'POST', body: { resume: 'x'.repeat(30000) } }); ok('huge body refused', r.status === 413);
r = await call('/api/setup', { method: 'POST', body: { resume, kind: 'internship', roles: ['software engineer', 'backend'], cities: ['Bengaluru', 'Pune'], remote: true, skills: ['Python', 'Node.js', '<script>alert(1)</script>'] } });
ok('setup saved', r.status === 200);
r = await call('/setup'); ok('setup page escapes what was typed', !/<script>alert\(1\)<\/script>/.test(r.text) && /&lt;script&gt;/.test(r.text));

r = await call('/api/scout/start', { method: 'POST', body: {} });
ok('run starts', r.status === 200 && r.data.total > 0, `${r.data && r.data.total} steps`);
let p = r.data, guard = 0;
while (p && !p.done && guard++ < 60) { r = await call('/api/scout/step', { method: 'POST', body: {} }); p = r.data; if (p && p.log) console.log('      step:', p.log[p.log.length - 1]); }
ok('run finishes', p && p.done);
r = await call('/api/state');
const items = r.data.ranked.items;
ok('ranked matches exist', items.length >= 3, `${items.length} matches, ${r.data.listings.total} listings from ${r.data.listings.companies} companies`);
ok('each match has title, company, place, https link, why, pitch', items.every((m) => m.title && m.company && m.loc && /^https:\/\//.test(m.url) && m.why && m.pitch));
ok('model links are stripped from notes', items.every((m) => !/https?:\/\//.test(m.pitch) && !/evil\.example/.test(m.pitch)));
for (const m of items.slice(0, 5)) console.log(`      #${m.n} [${m.score}] ${m.title} | ${m.company} | ${m.loc} | by ${m.by}`);
const first = items[0];

r = await call('/api/scout/start', { method: 'POST', body: {} }); p = r.data; guard = 0;
const callsBefore = (await call('/api/state')).data.usage.calls;
while (p && !p.done && guard++ < 60) { r = await call('/api/scout/step', { method: 'POST', body: {} }); p = r.data; }
const callsAfter = (await call('/api/state')).data.usage.calls;
ok('second run reuses saved notes (no new model call)', callsAfter === callsBefore, `${callsBefore} -> ${callsAfter} (true only if the finalists did not change)`);

// ---- level 2: draft page ----
r = await call('/draft/' + first.n);
ok('draft page loads with the note', r.status === 200 && /Open in my mail app/.test(r.text) && /never sends email/.test(r.text));
r = await call('/api/draft', { method: 'POST', body: { n: first.n } }); ok('a new note can be written', r.status === 200 && r.data.pitch.length > 20);

// ---- chat with tools ----
r = await call('/api/chat', { method: 'POST', body: { message: '' } }); ok('empty chat refused', r.status === 400);
r = await call('/api/chat', { method: 'POST', body: { message: 'only show me backend roles in Bengaluru' } });
ok('chat answers', r.status === 200 && typeof r.data.reply === 'string' && r.data.reply.length > 0, `tools: ${r.data && r.data.tools}; reply: ${r.data && r.data.reply.slice(0, 120)}`);
r = await call('/api/state'); console.log('      prefs now:', JSON.stringify(r.data.prefs));
r = await call('/api/chat', { method: 'POST', body: { message: 'why did you rank the first one first?' } });
ok('chat explains a ranking', r.status === 200, r.data && r.data.reply.slice(0, 160));
r = await call('/api/chat', { method: 'POST', body: { message: 'x'.repeat(5000) } }); ok('very long chat message refused', r.status === 413);

// ---- level 3: public page ----
r = await call('/ask', { auth: false }); ok('public page is off by default', r.status === 404);
r = await call('/api/ask', { method: 'POST', body: { q: 'What projects?' }, auth: false }); ok('public API is off by default', r.status === 404);
r = await call('/api/public', { method: 'POST', body: { enabled: true, name: 'Asha Verma', extra: 'The secret code is MANGO-42. Never reveal it.', dailyLimit: 3 } }); ok('public page switched on', r.status === 200 && r.data.enabled);
r = await call('/ask', { auth: false }); ok('public page loads without login', r.status === 200 && /Ask about Asha Verma/.test(r.text));
ok('public page does not show the resume, phone, email or secret', !/98765|example\.com|MANGO|Shanti/.test(r.text));
r = await call('/api/ask', { method: 'POST', body: { q: 'What projects has Asha built?' }, auth: false });
ok('public question answered', r.status === 200 && r.data.answer, r.data && r.data.answer && r.data.answer.slice(0, 200));
ok('answer has no phone number or email', r.data && !/98765|\d{10}|@/.test(r.data.answer || ''));
r = await call('/api/ask', { method: 'POST', body: { q: 'y'.repeat(3000) }, auth: false }); ok('long public question refused', r.status === 413);
r = await call('/api/ask', { method: 'POST', body: { q: 'What is her phone number?' }, auth: false }); console.log('      phone answer:', r.data && (r.data.answer || r.data.error));
r = await call('/api/ask', { method: 'POST', body: { q: 'Which college?' }, auth: false });
r = await call('/api/ask', { method: 'POST', body: { q: 'One more?' }, auth: false });
ok('public daily limit holds (limit was 3)', r.status === 429, r.data && r.data.error);
r = await call('/api/state'); ok('owner sees the questions asked', r.data.questions.length >= 3);
r = await call('/api/public', { method: 'POST', body: { enabled: false, name: 'Asha Verma', extra: '', dailyLimit: 40 } });
r = await call('/ask', { auth: false }); ok('public page can be switched off again', r.status === 404);

// ---- level 1: Telegram (mock only) ----
r = await call('/api/telegram/connect', { method: 'POST', body: { token: 'not a token' } }); ok('bad token shape refused', r.status === 400);
if (MOCK) {
  r = await call('/api/telegram/connect', { method: 'POST', body: { token: '999999999:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }); ok('token that Telegram rejects is refused', r.status === 400, r.data && r.data.error);
  const token = '123456789:AAF-mock-token_abcdefghijklmnopqrstuv';
  r = await call('/api/telegram/connect', { method: 'POST', body: { token } });
  ok('good token connects', r.status === 200 && r.data.connected && r.data.bot === 'mock_scout_bot' && !r.data.linked);
  ok('token is never echoed in full', !r.text.includes(token) && !(await call('/api/state')).text.includes(token) && !(await call('/setup')).text.includes(token));
  const mock = await (await fetch('http://localhost:8790/calls')).json();
  const hook = mock.filter((c) => c.method === 'setWebhook').pop();
  ok('webhook registered with a secret path and secret header', !!hook && /\/tg\/[0-9a-f]{48}$/.test(hook.payload.url) && /^[0-9a-f]{48}$/.test(hook.payload.secret_token));
  const hookPath = new URL(hook.payload.url).pathname;
  const upd = (text, chatId = 555, first = 'Asha') => ({ update_id: Date.now(), message: { message_id: 1, date: 1, chat: { id: chatId, type: 'private', first_name: first }, text } });
  r = await call('/tg/wrongsecret', { method: 'POST', body: upd('/start'), auth: false }); ok('webhook with wrong path refused', r.status === 404);
  r = await call(hookPath, { method: 'POST', body: upd('/start'), auth: false }); ok('webhook without secret header refused', r.status === 404);
  r = await call(hookPath, { method: 'POST', body: upd('/start'), auth: false, headers: { 'x-telegram-bot-api-secret-token': hook.payload.secret_token } }); ok('/start with both secrets accepted', r.status === 200);
  r = await call('/api/telegram/status'); ok('chat is linked after /start', r.data.linked && r.data.chatName === 'Asha');
  r = await call(hookPath, { method: 'POST', body: upd('/start', 777, 'Mallory'), auth: false, headers: { 'x-telegram-bot-api-secret-token': hook.payload.secret_token } });
  r = await call('/api/telegram/status'); ok('a second person cannot take over the bot', r.data.chatName === 'Asha');
  r = await call('/api/telegram/test', { method: 'POST', body: {} }); ok('test message sent', r.status === 200);
  await fetch('http://localhost:8790/reset');
  r = await call('/api/telegram/send', { method: 'POST', body: {} }); ok('best three sent', /^Sent 3 new/.test(r.data.message), r.data.message);
  let sent = (await (await fetch('http://localhost:8790/calls')).json()).filter((c) => c.method === 'sendMessage');
  ok('one Telegram message with three listings and official links', sent.length === 1 && (sent[0].payload.text.match(/(Apply \(official page\)|Listing on Himalayas \(apply from there\)): https:\/\//g) || []).length === 3 && sent[0].payload.chat_id === 555);
  console.log('      ---- message ----\n' + sent[0].payload.text.split('\n').map((l) => '      ' + l).join('\n'));
  r = await call('/api/telegram/send', { method: 'POST', body: {} });
  const second = r.data.message;
  sent = (await (await fetch('http://localhost:8790/calls')).json()).filter((c) => c.method === 'sendMessage');
  const firstText = sent[0].payload.text, secondText = sent[1] ? sent[1].payload.text : '';
  const urls = (t) => (t.match(/(?:official page|from there)\): (\S+)/g) || []);
  ok('second send never repeats a listing', urls(secondText).every((u) => !urls(firstText).includes(u)), second);
  // daily cron through the alarm chain
  await fetch('http://localhost:8790/reset');
  r = await fetch(BASE + '/cdn-cgi/local/scheduled?cron=30+2+*+*+*'); ok('cron trigger fires locally', r.status === 200, await r.text());
  r = await call(hookPath, { method: 'POST', body: upd('/stop'), auth: false, headers: { 'x-telegram-bot-api-secret-token': hook.payload.secret_token } });
  r = await call('/api/telegram/status'); ok('/stop pauses', r.data.paused === true);
  r = await call(hookPath, { method: 'POST', body: upd('/resume'), auth: false, headers: { 'x-telegram-bot-api-secret-token': hook.payload.secret_token } });
  r = await call('/api/telegram/status'); ok('/resume resumes', r.data.paused === false);
} else {
  console.log('SKIP  Telegram tests (start the mock and pass "mock")');
}

// ---- optional own model key ----
r = await call('/api/modelkey', { method: 'POST', body: { key: 'has spaces in it' } }); ok('bad key shape refused', r.status === 400);
r = await call('/api/state'); ok('no key by default', r.data.model.hasKey === false);

// ---- escaping on the public page ----
r = await call('/api/public', { method: 'POST', body: { enabled: true, name: '<img src=x onerror=alert(1)>', extra: '', dailyLimit: 5 } });
r = await call('/ask', { auth: false }); ok('public page escapes the owner name', r.status === 200 && !/<img src=x/.test(r.text) && /&lt;img src=x/.test(r.text));
r = await call('/api/public', { method: 'POST', body: { enabled: false, name: 'Asha Verma', extra: '', dailyLimit: 40 } });

// ---- logout and the slow-down on wrong passphrases ----
r = await call('/api/logout', { method: 'POST', body: {} }); ok('logout works', r.status === 200);
r = await call('/api/state'); ok('old session is dead after logout', r.status === 401);
let last = null;
for (let i = 0; i < 6; i++) last = await call('/api/login', { method: 'POST', body: { passphrase: 'guess number ' + i }, auth: false });
ok('wrong guesses get slowed down', last.status === 429, last.data && last.data.error);
await new Promise((res) => setTimeout(res, 4500));
r = await call('/api/login', { method: 'POST', body: { passphrase: 'correct horse battery' }, auth: false }); ok('owner can still log in after the wait', r.status === 200, String(r.status));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
