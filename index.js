import { randomUUID } from 'node:crypto';

const BOOT_KEY = Symbol.for('dsh-plugin-reply-and-side-chat/boot');
const BOOT_META = 'dsh-reply-and-side-chat-boot';

export function apply(ctx) {
  // A choice made after the last completed turn lies outside the fork's event prefix.
  // Record it on the new side agent only. The Web picker also saves a profile default.
  ctx.inject(['agents', 'sessionQuery'], (scope) => {
    scope.on('agent/created', async ({ agent, source, signal }) => {
      const { origin, parentSession } = agent.session.header;
      if (source !== 'startup' || origin !== 'side' || !parentSession) return;
      let selection = scope.agents.get(parentSession)?.model.current();
      if (!selection) {
        const parent = await scope.sessionQuery.observeSession(parentSession, { signal });
        try {
          selection = parent.projections?.values.modelSelection?.next;
        } finally {
          parent[Symbol.dispose]();
        }
      }
      if (selection) agent.model.select(selection);
    });
  });

  // Kept on globalThis so reloading only this plugin does not count as a restart.
  globalThis[BOOT_KEY] ??= randomUUID();
  const boot = globalThis[BOOT_KEY];
  const meta = `<meta name="${BOOT_META}" content="${boot}">`;
  ctx.inject(['webServer'], (scope) => {
    scope.effect(
      () => scope.webServer.tapIndex((html) => html.replace(/<head(\s[^>]*)?>/i, (head) => `${head}${meta}`)),
      'reply-and-side-chat: boot id',
    );
  });
}
