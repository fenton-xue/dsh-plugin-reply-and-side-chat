import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { apply } from '../index.js';

const model = { provider: 'local', model: 'B', reasoningEffort: 'high' };

function host(live) {
  const selected = [];
  let created;
  let disposed = 0;
  const scope = {
    on(name, handler) {
      assert.equal(name, 'agent/created');
      created = handler;
    },
    agents: { get: id => live && id === 'parent' ? { model: { current: () => model } } : undefined },
    sessionQuery: {
      async observeSession(id) {
        assert.equal(id, 'parent');
        return {
          projections: { values: { modelSelection: { next: model, lastUsed: { ...model, model: 'A' } } } },
          [Symbol.dispose]() { disposed++; },
        };
      },
    },
  };
  apply({ inject: (deps, mount) => { if (deps.includes('agents')) mount(scope); } });
  return {
    selected, disposed: () => disposed,
    create: (origin, source = 'startup') => created({
      source, agent: {
        session: { header: { origin, parentSession: 'parent' } },
        model: { select: selection => selected.push(selection) },
      },
    }),
  };
}

test('新侧聊继承主会话当前的提供商、模型和推理强度，恢复会话时保留原选择', async () => {
  const h = host(true);
  await h.create('side');
  await h.create('side', 'resume');
  await h.create('subagent');
  await h.create('rewind');
  await h.create(undefined);
  assert.deepEqual(h.selected, [model]);
  assert.equal(h.disposed(), 0);
});

test('主会话尚未加载时读取下一轮选模并释放快照', async () => {
  const h = host(false);
  await h.create('side');
  assert.deepEqual(h.selected, [model]);
  assert.equal(h.disposed(), 1);
});

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function fixture(initial = {}) {
  const slots = new Map();
  const archived = [];
  const sent = [];
  const restored = [];
  let stored = { boot: 'current', chats: { tab: { id: 'tab', parent: 'main', ...initial } } };
  let plugin, close, codec, rule;
  const session = {
    getSnapshot: () => ({ openState: 'open' }),
    rename: async () => ({ ok: true }),
    beginSubmission: () => ({ requestId: 'request', abandon() {} }),
    async prompt(parts, mode, signal, requestId) {
      sent.push([parts[0].text, mode, requestId]);
      return { ok: true };
    },
  };
  const binding = { session, sessionId: 'child' };
  const ctx = {
    effect: setup => setup(),
    locale: { register() {}, bind: () => key => key },
    slots: { inject: (_, mount) => mount(), register: options => slots.set(options.name, options) },
    inputTriggers: { registerSource: source => { codec = source.codec; } },
    uiConversation: { userText: { register: value => { rule = value; } } },
    sidebarRight: { registerCloseHandler: (_, handler) => { close = handler; } },
    sidebarRightTabs: { register() {} },
    uiWorkspace: { archiveSession: async id => { archived.push(id); } },
    conversation: { input: { requestDraftInitialization: (_, options) => restored.push(options.prompt) } },
    sessions: {
      list: { getSnapshot: () => ({ byId: {} }) },
      async fork(options) {
        assert.equal(options.origin, 'side');
        assert.equal(options.sessionId, 'main');
        assert.equal(options.atSeq, undefined);
        options.onCreated('child');
        return 'child';
      },
      async using(id, options, operation) {
        assert.equal(id, binding.sessionId);
        assert.equal(options.facets.conversation, true);
        await operation({ binding });
      },
    },
  };
  runInNewContext(client, {
    window: { __ModuleLoader__: { load: module => { plugin = module.factory(() => ({})); } } },
    navigator: { platform: 'MacIntel' },
    document: { querySelector: () => ({ getAttribute: () => 'current' }) },
    localStorage: {
      getItem: () => JSON.stringify(stored),
      setItem: (_, value) => { stored = JSON.parse(value); },
    },
  });
  plugin.apply(ctx);
  const tab = slots.get('sidebar.right.pane.tab').inject();
  return {
    ctx, session, binding, archived, sent, restored, slots, codec, rule,
    chat: () => stored.chats.tab, start: () => tab.start('tab', 'hello'),
    retain: () => tab.retain('child'), close: () => close('main', { contentId: 'tab' }),
  };
}

test('同一个标签只分叉一次，发送与原生面板都保留对话，关闭归档子会话', async () => {
  const f = fixture();
  await Promise.all([f.start(), f.start()]);
  assert.deepEqual(f.sent, [['hello', 'queue', 'request']]);
  assert.equal(f.chat().forkId, 'child');
  let folded, released = false;
  f.ctx.sessions.retain = (id, options) => {
    assert.equal(id, 'child');
    assert.equal(options.facets.conversation, true);
    return { binding: f.binding, release: () => { released = true; } };
  };
  f.ctx.uiConversation.binding = binding => {
    assert.equal(binding, f.binding);
    return { setInheritedHistoryFolded: value => { folded = value; } };
  };
  const held = f.retain();
  assert.equal(folded, true);
  held.release();
  assert.equal(released, true);
  f.close();
  assert.deepEqual(f.archived, ['child']);
  assert.equal(f.chat(), undefined);
});

test('分叉期间关闭标签，跳过发送并回收晚到的子会话', async () => {
  const f = fixture();
  const send = f.start();
  f.close();
  await send;
  assert.deepEqual(f.archived, ['child']);
  assert.deepEqual(f.sent, []);
});

test('分叉后工作区挂接失败或会话打开失败，归档子会话并保留草稿', async () => {
  for (const stage of ['fork', 'open']) {
    const f = fixture();
    if (stage === 'fork') f.ctx.sessions.fork = async ({ onCreated }) => {
      onCreated('child');
      throw new Error(stage);
    };
    else f.session.getSnapshot = () => ({ openState: 'error', openError: { message: stage } });
    await f.start();
    assert.deepEqual(f.archived, ['child']);
    assert.deepEqual(f.sent, []);
    assert.equal(f.chat().error, stage);
    assert.equal(f.chat().draft, 'hello');
    assert.equal(f.chat().forkId, undefined);
  }
});

test('首次提交被拒绝时撤回本地回显并将正文交还原生输入框', async () => {
  const f = fixture();
  let abandoned = false;
  f.session.beginSubmission = () => ({ abandon: () => { abandoned = true; } });
  f.session.prompt = async () => ({ ok: false, error: { message: 'rejected' } });
  await f.start();
  assert.equal(abandoned, true);
  assert.equal(f.chat().error, 'rejected');
  assert.deepEqual(f.restored, ['hello']);
  assert.deepEqual(f.archived, []);
});

test('原生选区入口和回复编解码同时注册，回复可包含字面结束标签', async () => {
  const f = fixture();
  assert.ok(f.slots.has('conversation.chat.selection-actions'));
  const ref = JSON.stringify({ q: 'a</quote>b', r: 'c</reply>d' });
  const text = await f.codec.serialize(ref);
  const node = f.rule.match(text, 0);
  assert.equal(node.data.quote, 'a</quote>b');
  assert.equal(node.data.reply, 'c</reply>d');
  assert.equal(node.end, text.length);
});

test('刷新页面后允许重试尚未分叉的草稿', async () => {
  const f = fixture({ status: 'sending', draft: 'hello' });
  await f.start();
  assert.equal(f.sent.length, 1);
});
