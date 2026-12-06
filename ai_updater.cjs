const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

require('dotenv').config({ path: path.join(os.homedir(), '.env') });
require('dotenv').config();

const ROOT = __dirname;
const TG = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
const ADMIN = String(process.env.ADMIN_CHAT_ID || process.env.OWNER_CHAT_ID || '');
const KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const ALLOWED = new Set([
  'server.cjs',
  'public/index.html',
  'extra_rules.txt',
  'knowledge.json'
]);

const STATE = path.join(os.homedir(), '.seya-ai-updater-state.json');
const BACKUPS = path.join(os.homedir(), '.seya-ai-backups');
let offset = 0;
let busy = false;

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

async function telegram(method, data = {}) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(35000)
  });
  const d = await r.json();
  if (!d.ok) throw new Error(d.description || 'Telegram error');
  return d.result;
}

async function reply(text) {
  await telegram('sendMessage', {
    chat_id: ADMIN,
    text: String(text).slice(0, 4000)
  });
}

function safeGitReady() {
  if (git(['branch', '--show-current']) !== 'main')
    throw new Error('Current branch main አይደለም።');

  if (!git(['remote', 'get-url', 'origin']))
    throw new Error('GitHub origin remote አልተገኘም።');

  if (git(['diff', '--cached', '--quiet']) !== '')
    throw new Error(''); // unused
}

async function askGemini(instruction) {
  const system = `
You are the code-maintenance AI for the SEYA DESIGN project.

The owner's instruction is to modify the existing project code.
Return ONLY valid JSON in this exact structure:
{
  "summary": "short explanation in Amharic",
  "files": [
    {"path": "server.cjs", "content": "complete new file content"}
  ]
}

Rules:
- Allowed paths ONLY: server.cjs, public/index.html, extra_rules.txt, knowledge.json.
- Return complete file contents, not patches or partial snippets.
- Do not return shell commands, scripts to execute, or instructions to run commands.
- Never request, print, modify, or expose API keys, tokens, passwords, or .env files.
- Preserve existing working features and project structure.
- Make only changes necessary for the owner's instruction.
- Do not invent business facts, prices, services, or customer information.
- For server.cjs, preserve existing API routes and server functionality.
- Return at most 3 changed files.
- If the request cannot be safely completed, return {"summary":"reason","files":[]}.
`;

  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(120000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{
          role: 'user',
          parts: [{ text: 'OWNER INSTRUCTION:\n' + instruction }]
        }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1
        }
      })
    }
  );

  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || `Gemini HTTP ${r.status}`);

  let output = data.candidates?.[0]?.content?.parts
    ?.map(p => p.text || '').join('').trim();

  if (!output) throw new Error('Gemini ባዶ ምላሽ ሰጥቷል።');

  output = output.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(output);
}

async function updateProject(instruction) {
  if (busy) throw new Error('ሌላ ማሻሻያ እየተሰራ ነው።');
  busy = true;

  const originals = new Map();
  const changed = [];

  try {
    if (git(['branch', '--show-current']) !== 'main')
      throw new Error('Branch main ላይ አይደለህም።');

    if (git(['diff', '--cached', '--name-only']))
      throw new Error('ቀድሞ staged የተደረጉ ለውጦች አሉ። መጀመሪያ አጽዳ።');

    await reply('🤖 Gemini መመሪያህን እየተረዳ ነው...');

    const result = await askGemini(instruction);
    if (!Array.isArray(result.files) || result.files.length === 0)
      throw new Error(result.summary || 'Gemini ሊያስተካክለው አልቻለም።');

    if (result.files.length > 3)
      throw new Error('ከ3 ፋይሎች በላይ ማሻሻል አይፈቀድም።');

    fs.mkdirSync(BACKUPS, { recursive: true });

    for (const item of result.files) {
      if (!item || !ALLOWED.has(item.path))
        throw new Error('ያልተፈቀደ ፋይል፦ ' + (item?.path || 'unknown'));

      if (typeof item.content !== 'string' || item.content.length > 300000)
        throw new Error('የፋይሉ ይዘት ትክክል አይደለም።');

      const target = path.resolve(ROOT, item.path);
      if (!target.startsWith(ROOT + path.sep))
        throw new Error('የፋይል መንገድ አደገኛ ነው።');

      if (!fs.existsSync(target))
        throw new Error('ፋይሉ አልተገኘም፦ ' + item.path);

      const old = fs.readFileSync(target, 'utf8');
      if (old === item.content) continue;

      originals.set(target, old);
      const backupName = item.path.replaceAll('/', '_') + '-' + Date.now() + '.bak';
      fs.writeFileSync(path.join(BACKUPS, backupName), old);
      fs.writeFileSync(target, item.content, 'utf8');
      changed.push(item.path);
    }

    if (!changed.length)
      throw new Error('ምንም አዲስ ለውጥ አልተገኘም።');

    // JavaScript syntax validation
    if (changed.includes('server.cjs'))
      execFileSync('node', ['--check', 'server.cjs'], { cwd: ROOT, stdio: 'pipe' });

    // Git whitespace validation
    git(['diff', '--check']);

    // Stage only the files modified by Gemini
    git(['add', '--', ...changed]);

    if (!git(['diff', '--cached', '--name-only']))
      throw new Error('Git ለcommit የሚሆን ለውጥ አላገኘም።');

    git(['diff', '--cached', '--check']);

    const summary = String(result.summary || 'የፕሮጀክት ማሻሻያ').slice(0, 300);
    git(['-c', 'user.name=SEYA AI Updater',
         '-c', 'user.email=seya-ai-updater@users.noreply.github.com',
         'commit', '-m', `AI update: ${summary}`]);

    await reply('✅ ኮዱ ተስተካክሏል። ወደ GitHub main እየተላከ ነው...');

    git(['push', 'origin', 'main']);

    return `✅ ማሻሻያው ተሳክቷል!\n\n📝 ${summary}\n\n📁 የተቀየሩ ፋይሎች:\n${changed.join('\n')}\n\n🚀 GitHub main: PUSH SUCCESS`;
  } catch (err) {
    // Restore files if validation failed before a commit
    if (originals.size) {
      try {
        const head = git(['rev-parse', 'HEAD']);
        const status = git(['status', '--porcelain']);
        const committed = !status.includes('??') && head !== '';
        if (committed) {
          // Keep committed files intact; a push failure must not erase a commit.
        } else {
          for (const [file, content] of originals)
            fs.writeFileSync(file, content, 'utf8');
          try { git(['reset', '--']); } catch {}
        }
      } catch {}
    }
    throw err;
  } finally {
    busy = false;
  }
}

async function handle(message) {
  if (!message?.text || String(message.chat?.id) !== ADMIN) return;

  const text = message.text.trim();

  if (text === '/start' || text === '/help') {
    return reply(
      '🤖 SEYA DESIGN AI CODE UPDATER\n\n' +
      'በቀጥታ የምትፈልገውን የኮድ ማሻሻያ መመሪያ ላክ።\n\n' +
      '/status - የGitHub ሁኔታ\n' +
      '/help - እገዛ'
    );
  }

  if (text === '/status') {
    return reply(
      '📍 Branch: ' + git(['branch', '--show-current']) +
      '\n📦 ' + git(['status', '-sb']) +
      '\n🤖 Agent: ONLINE'
    );
  }

  if (text.startsWith('/')) return reply('ያልታወቀ ትዕዛዝ ነው። /help');

  try {
    const result = await updateProject(text);
    await reply(result);
  } catch (e) {
    await reply('❌ ማሻሻያው አልተሳካም።\n' + String(e.message).slice(0, 2500));
  }
}

async function main() {
  if (!TG || !ADMIN || !KEY)
    throw new Error('Telegram Token, Admin ID ወይም Gemini API Key በ.env ውስጥ አልተገኘም።');

  if (git(['branch', '--show-current']) !== 'main')
    throw new Error('Git branch main ላይ መሆን አለበት።');

  if (fs.existsSync(STATE)) {
    try {
      offset = JSON.parse(fs.readFileSync(STATE, 'utf8')).offset || 0;
    } catch {}
  } else {
    // Skip old pending Telegram messages on first launch
    const old = await telegram('getUpdates', { offset: -1, timeout: 0 });
    if (old.length) offset = old[old.length - 1].update_id + 1;
    fs.writeFileSync(STATE, JSON.stringify({ offset }));
  }

  console.log('SEYA AI Updater is running.');

  while (true) {
    try {
      const updates = await telegram('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message']
      });

      for (const update of updates) {
        offset = update.update_id + 1;
        fs.writeFileSync(STATE, JSON.stringify({ offset }));

        try {
          await handle(update.message);
        } catch (e) {
          console.error(e.message);
        }
      }
    } catch (e) {
      console.error('Telegram polling:', e.message);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

main().catch(e => {
  console.error('START ERROR:', e.message);
  process.exit(1);
});
